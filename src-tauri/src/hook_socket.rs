//! Serves the requests that agents' hooks and helper commands send the app, and asks the user
//! the questions some of them need: creating a task, or running QA.
//!
//! A tool permission question is not one of them: agents ask those in their own terminal. A
//! permission question from an older `brachio` helper gets no answer, so the agent asks in its
//! terminal as usual.
//!
//! A question stays open for as long as the asking connection does. When the connection ends
//! first, because the agent stopped waiting, the question is closed and a late click is ignored.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, Result};
use brachio_runtime::approval::Decision;
use brachio_runtime::hook_token;
use brachio_runtime::mailbox::{self, MailRequest, MailResponse};
use brachio_runtime::wire::{read_message, write_message, MAX_MESSAGE, MAX_RESPONSE};
use interprocess::local_socket::tokio::prelude::*;
use interprocess::local_socket::tokio::{Listener, Stream};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::oneshot;

use crate::child_task_request::{ChildRequest, ChildTasks};

/// How long a client may take to send its request once connected.
const READ_TIMEOUT: Duration = Duration::from_secs(5);
/// How long to wait after a connection could not be accepted, such as when files run out.
const ACCEPT_PAUSE: Duration = Duration::from_millis(100);
const REVIEW_PROMPT_CHARS: usize = 2000;

/// True when the client sends back an acknowledgement of exactly `ids` in time.
///
/// A write to a closed connection can still succeed into the operating system's buffer, so only
/// this answer proves the client received the messages. An older `brachio` never acknowledges:
/// its messages stay unread and are shown again, which is a duplicate, never a loss.
async fn acknowledged(reader: &mut BufReader<Stream>, ids: &[String]) -> bool {
    let Ok(Ok(Some(message))) =
        tokio::time::timeout(mailbox::ACK_TIMEOUT, read_message(reader, MAX_MESSAGE)).await
    else {
        return false;
    };
    let Ok(MailRequest::Ack { ids: acked }) = serde_json::from_slice(&message) else {
        return false;
    };
    let mut acked = acked;
    let mut expected = ids.to_vec();
    acked.sort();
    expected.sort();
    acked == expected
}

/// What the user is asked to allow.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuestionKind {
    QaRun,
    CreateTask,
}

/// A question the user is being asked.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub kind: QuestionKind,
    /// Identifies the question in [`Approvals::answer`].
    pub id: u64,
    /// The terminal the question belongs to, such as `<task id>:agent`.
    pub key: String,
    /// What would happen, ready to display as text.
    pub review: String,
}

/// What the interface needs to hear about.
#[derive(Debug, Clone, PartialEq)]
pub enum Notice {
    /// A question is waiting for the user.
    Asked(Question),
    /// A question is over, answered or not, and its bar should go away.
    Closed(u64),
    /// The client hung up before the user answered in the app, sent before `Closed`.
    HungUp(u64),
    /// A hook refused a tool call on its own, for the task's Activity history.
    PolicyDecided {
        key: String,
        summary: String,
        allowed: bool,
        rule: String,
    },
}

struct Pending {
    question: Question,
    sender: oneshot::Sender<Decision>,
}

type Delivered = Box<dyn Fn(&[String]) + Send + Sync>;

/// The open questions, and who to tell about changes.
pub struct Approvals {
    pending: Mutex<HashMap<u64, Pending>>,
    next: AtomicU64,
    knows: Box<dyn Fn(&str) -> bool + Send + Sync>,
    notify: Box<dyn Fn(Notice) + Send + Sync>,
    mail: Arc<dyn Fn(MailRequest) -> MailResponse + Send + Sync>,
    delivered: Delivered,
    children: Box<dyn ChildTasks>,
    /// When set, a connection must open with this token or it is dropped unanswered.
    token: OnceLock<String>,
}

impl Approvals {
    /// `knows` says whether a terminal key belongs to an agent task of this app; a blocked tool
    /// call from any other key is not recorded. `notify` is called for every change.
    #[cfg(test)]
    pub fn new(
        knows: impl Fn(&str) -> bool + Send + Sync + 'static,
        notify: impl Fn(Notice) + Send + Sync + 'static,
    ) -> Arc<Self> {
        Self::with_mail(
            knows,
            notify,
            |_| MailResponse::Error {
                message: "Messages are not available.".to_owned(),
            },
            NoChildTasks,
        )
    }

    /// Like [`Approvals::new`], and `mail` answers the message requests that arrive on the same
    /// socket. `children` checks and carries out requests to create tasks, which wait for the
    /// user's answer in the app.
    #[cfg(test)]
    pub fn with_mail(
        knows: impl Fn(&str) -> bool + Send + Sync + 'static,
        notify: impl Fn(Notice) + Send + Sync + 'static,
        mail: impl Fn(MailRequest) -> MailResponse + Send + Sync + 'static,
        children: impl ChildTasks + 'static,
    ) -> Arc<Self> {
        Self::with_delivery(knows, notify, mail, |_| {}, children)
    }

    /// Like [`Approvals::with_mail`], and `delivered` is given the ids of the messages a `check`
    /// answer carried once the client acknowledged exactly those ids, so the caller marks them
    /// read. A write that succeeds only means the bytes were handed to the operating system, so
    /// without the acknowledgement they stay unread: delivery is at least once, a duplicate is
    /// possible and a loss is not.
    pub fn with_delivery(
        knows: impl Fn(&str) -> bool + Send + Sync + 'static,
        notify: impl Fn(Notice) + Send + Sync + 'static,
        mail: impl Fn(MailRequest) -> MailResponse + Send + Sync + 'static,
        delivered: impl Fn(&[String]) + Send + Sync + 'static,
        children: impl ChildTasks + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            delivered: Box::new(delivered),
            pending: Mutex::default(),
            next: AtomicU64::new(1),
            knows: Box::new(knows),
            notify: Box::new(notify),
            mail: Arc::new(mail),
            children: Box::new(children),
            token: OnceLock::new(),
        })
    }

    /// Makes every connection prove it knows `token` before its request is read. Set once, before
    /// the socket is served.
    pub fn require_token(&self, token: String) {
        let _ = self.token.set(token);
    }

    /// Passes the user's choice to the waiting request. `false` when the question is already over.
    pub fn answer(&self, id: u64, decision: Decision) -> bool {
        let sender = self.pending.lock().ok().and_then(|mut map| map.remove(&id));
        sender.is_some_and(|pending| pending.sender.send(decision).is_ok())
    }

    /// The questions still waiting, oldest first, for an interface that missed their `Asked`
    /// notice.
    pub fn pending_questions(&self) -> Vec<Question> {
        let mut questions: Vec<Question> = self
            .pending
            .lock()
            .map(|map| {
                map.values()
                    .map(|pending| pending.question.clone())
                    .collect()
            })
            .unwrap_or_default();
        questions.sort_by_key(|question| question.id);
        questions
    }

    /// Shows the user a question raised by the app itself and blocks until they answer. Call it
    /// off the async runtime. `None` when the question could not be shown.
    pub fn ask_blocking(&self, key: String, review: String) -> Option<Decision> {
        let (id, receiver) = self.open(key, review, QuestionKind::QaRun).ok()?;
        let decision = receiver.blocking_recv().ok();
        if let Ok(mut map) = self.pending.lock() {
            map.remove(&id);
        }
        (self.notify)(Notice::Closed(id));
        decision
    }

    fn open(
        &self,
        key: String,
        review: String,
        kind: QuestionKind,
    ) -> Result<(u64, oneshot::Receiver<Decision>)> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        let question = Question {
            kind,
            id,
            key,
            review,
        };
        self.pending
            .lock()
            .map_err(|_| anyhow!("question list lock poisoned"))?
            .insert(
                id,
                Pending {
                    question: question.clone(),
                    sender,
                },
            );
        (self.notify)(Notice::Asked(question));
        Ok((id, receiver))
    }

    /// Serves hooks and helper commands for as long as the app runs.
    pub async fn serve(self: Arc<Self>, listener: Listener) {
        loop {
            let stream = match listener.accept().await {
                Ok(stream) => stream,
                // One failed accept must not cut every agent off from the app.
                Err(error) => {
                    tracing::warn!(%error, "could not accept a hook connection");
                    tokio::time::sleep(ACCEPT_PAUSE).await;
                    continue;
                }
            };
            let approvals = Arc::clone(&self);
            tauri::async_runtime::spawn(async move {
                if let Err(error) = approvals.handle(stream).await {
                    tracing::debug!(%error, "hook request ended");
                }
            });
        }
    }

    async fn handle(&self, stream: Stream) -> Result<()> {
        let mut reader = BufReader::new(stream);
        if let Some(token) = self.token.get() {
            let proven = tokio::time::timeout(READ_TIMEOUT, hook_token::verify(&mut reader, token))
                .await
                .unwrap_or(false);
            if !proven {
                return Err(anyhow!("connection did not present the hook token"));
            }
        }
        let message = tokio::time::timeout(READ_TIMEOUT, read_message(&mut reader, MAX_MESSAGE))
            .await??
            .ok_or_else(|| anyhow!("connection closed before a request"))?;
        let value: Value = serde_json::from_slice(&message)?;
        if !mailbox::is_mail(&value) {
            // An older helper's permission question. Closing without an answer leaves it to the
            // agent's own terminal prompt.
            return Err(anyhow!("not a request this app answers"));
        }
        let request: MailRequest = serde_json::from_value(value)?;
        let consuming = matches!(request, MailRequest::Check { peek: false, .. });
        let notice_key = match &request {
            MailRequest::UnreadNotice {
                key,
                acknowledge: true,
            } => Some(key.clone()),
            _ => None,
        };
        let response = match request {
            MailRequest::CreateTask {
                key,
                title,
                prompt,
                agent,
                base,
                after,
            } => {
                let request = ChildRequest {
                    key,
                    title,
                    prompt,
                    agent,
                    base,
                    after,
                };
                self.create_task(&mut reader, request).await
            }
            MailRequest::WaitTasks {
                key,
                all,
                timeout_secs,
            } => {
                let timeout = Duration::from_secs(timeout_secs.clamp(1, mailbox::MAX_WAIT_SECS));
                let poll = || {
                    (self.mail)(MailRequest::WaitTasks {
                        key: key.clone(),
                        all,
                        timeout_secs,
                    })
                };
                let waiting = crate::mailbox::wait_for_reports(
                    poll,
                    all,
                    timeout,
                    crate::mailbox::WAIT_INTERVAL,
                );
                tokio::select! {
                    response = waiting => response,
                    // The agent was interrupted and its command closed the connection.
                    _ = reader.fill_buf() => return Ok(()),
                }
            }
            MailRequest::ToolBlocked { key, tool, reason } => {
                // Already refused by the hook; this only leaves a record in Activity.
                if (self.knows)(&key) {
                    (self.notify)(Notice::PolicyDecided {
                        summary: format!("{tool}: {reason}"),
                        key,
                        allowed: false,
                        rule: "blocked credential access".to_owned(),
                    });
                }
                MailResponse::ToolBlocked
            }
            other => {
                // Mail handling takes the database lock and may run Git.
                let mail = Arc::clone(&self.mail);
                tauri::async_runtime::spawn_blocking(move || mail(other))
                    .await
                    .unwrap_or_else(|error| MailResponse::Error {
                        message: format!("The request could not be handled: {error}"),
                    })
            }
        };
        write_message(reader.get_mut(), &response, MAX_RESPONSE).await?;
        if let (true, MailResponse::Messages { messages, .. }) = (consuming, &response) {
            let ids: Vec<String> = messages.iter().map(|message| message.id.clone()).collect();
            if !ids.is_empty() && acknowledged(&mut reader, &ids).await {
                (self.delivered)(&ids);
            }
        }
        if let (Some(key), MailResponse::NoticeOffer { ids, .. }) = (notice_key, response) {
            if !ids.is_empty() && acknowledged(&mut reader, &ids).await {
                let mail = Arc::clone(&self.mail);
                tauri::async_runtime::spawn_blocking(move || {
                    if let MailResponse::Error { message } =
                        mail(MailRequest::NoticeDelivered { key, ids })
                    {
                        tracing::warn!(%message, "could not acknowledge the mail notice");
                    }
                })
                .await?;
            }
        }
        Ok(())
    }

    /// Shows the user a question and waits for the answer. `None` when the client hung up first.
    async fn ask_user(
        &self,
        reader: &mut BufReader<Stream>,
        key: String,
        review: String,
        kind: QuestionKind,
    ) -> Result<Option<Decision>> {
        let (id, receiver) = self.open(key, review, kind)?;
        let mut hung_up = false;
        let outcome = tokio::select! {
            decision = receiver => decision.ok(),
            // The client closed its end: the agent stopped waiting.
            _ = reader.fill_buf() => {
                hung_up = true;
                None
            }
        };
        let still_open = self
            .pending
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&id))
            .is_some();
        if hung_up && still_open {
            (self.notify)(Notice::HungUp(id));
        }
        (self.notify)(Notice::Closed(id));
        Ok(outcome)
    }

    async fn create_task(
        &self,
        reader: &mut BufReader<Stream>,
        request: ChildRequest,
    ) -> MailResponse {
        let lead_id = match self.children.check(&request) {
            Ok(id) => id,
            Err(message) => return MailResponse::Error { message },
        };
        let review = format!(
            "Create task\n{}",
            serde_json::to_string_pretty(&json!({
                "title": request.title,
                "agent": request.agent_name(),
                "base": request.base,
                "after": request.after,
                "prompt": request.prompt.chars().take(REVIEW_PROMPT_CHARS).collect::<String>(),
            }))
            .unwrap_or_default()
        );
        let key = request.key.clone();
        match self
            .ask_user(reader, key, review, QuestionKind::CreateTask)
            .await
        {
            Ok(Some(Decision::Allow)) => {}
            Ok(_) | Err(_) => {
                return MailResponse::Error {
                    message: "The user did not allow creating the task.".to_owned(),
                }
            }
        }
        match self.children.create(lead_id, request).await {
            Ok(child) => MailResponse::TaskCreated {
                key: child.key,
                title: child.title,
                branch: child.branch,
            },
            Err(message) => MailResponse::Error { message },
        }
    }
}

/// Used where creating tasks is not wired up.
#[cfg(test)]
pub(crate) struct NoChildTasks;

#[cfg(test)]
impl ChildTasks for NoChildTasks {
    fn check(&self, _: &ChildRequest) -> Result<String, String> {
        Err("Creating tasks is not available.".to_owned())
    }

    fn create(&self, _: String, _: ChildRequest) -> crate::child_task_request::CreateFuture {
        Box::pin(async { Err("Creating tasks is not available.".to_owned()) })
    }
}

/// Why the app cannot take requests from agents' hooks for this run, when it cannot.
pub struct ApprovalOff(pub Option<String>);

#[tauri::command]
pub fn approval_unavailable(off: tauri::State<'_, ApprovalOff>) -> Option<String> {
    off.0.clone()
}

/// The questions still open, so a reloaded interface can show them again.
#[tauri::command]
pub fn pending_approvals(approvals: tauri::State<'_, Arc<Approvals>>) -> Vec<Question> {
    approvals.pending_questions()
}

/// The user's choice for an open question. Nothing else can answer one.
#[tauri::command]
pub fn approval_answer(approvals: tauri::State<'_, Arc<Approvals>>, id: u64, allow: bool) -> bool {
    let decision = if allow {
        Decision::Allow
    } else {
        Decision::Deny {
            message: "Denied in Brachio".to_owned(),
        }
    };
    approvals.answer(id, decision)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use brachio_runtime::approval::Decision;
    use brachio_runtime::transport;
    use brachio_runtime::wire::{read_message, write_message, MAX_MESSAGE, MAX_RESPONSE};
    use serde_json::json;

    use super::{Approvals, BufReader, Notice, Stream};
    use crate::child_task_request::{ChildRequest, ChildTask, ChildTasks, CreateFuture};

    fn start(known: &'static str) -> (String, Arc<Approvals>, Arc<Mutex<Vec<Notice>>>) {
        let name = format!(
            "approvals-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..10]
        );
        let notices = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&notices);
        let approvals = Approvals::new(
            move |key| key == known,
            move |notice| sink.lock().expect("lock").push(notice),
        );
        let listener = transport::listen(&name).expect("listen");
        tauri::async_runtime::spawn(Arc::clone(&approvals).serve(listener));
        (name, approvals, notices)
    }

    async fn first_question(notices: &Arc<Mutex<Vec<Notice>>>) -> u64 {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let asked = notices
                .lock()
                .expect("lock")
                .iter()
                .find_map(|notice| match notice {
                    Notice::Asked(question) => Some(question.id),
                    _ => None,
                });
            if let Some(id) = asked {
                return id;
            }
            assert!(Instant::now() < deadline, "no question arrived");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// The message an older `brachio hook permission-request` sends.
    fn legacy_permission_question() -> serde_json::Value {
        json!({
            "key": "task1:agent",
            "session_id": "s",
            "tool_name": "Bash",
            "review_input": "{\"command\":\"pnpm add zod\"}",
            "tool_use_id": "t"
        })
    }

    #[test]
    fn an_older_helpers_permission_question_gets_no_answer_and_opens_nothing() {
        tauri::async_runtime::block_on(async {
            let (name, approvals, notices) = start("task1:agent");
            let mut stream = transport::connect(&name).await.expect("connect");
            write_message(&mut stream, &legacy_permission_question(), MAX_MESSAGE)
                .await
                .expect("send question");
            let mut reader = BufReader::new(stream);
            let answer = tokio::time::timeout(
                Duration::from_secs(5),
                read_message(&mut reader, MAX_RESPONSE),
            )
            .await
            .expect("the app closes the connection at once");
            assert!(
                !matches!(answer, Ok(Some(_))),
                "the app answered: {answer:?}"
            );
            assert!(notices.lock().expect("lock").is_empty());
            assert!(approvals.pending_questions().is_empty());
        });
    }

    #[test]
    fn a_qa_run_question_is_listed_until_it_is_answered() {
        let approvals = Approvals::new(|_| true, |_| {});
        let asking = Arc::clone(&approvals);
        let thread =
            std::thread::spawn(move || asking.ask_blocking("t:agent".into(), "npm test".into()));
        let id = loop {
            if let Some(question) = approvals.pending_questions().first() {
                assert_eq!(question.kind, super::QuestionKind::QaRun);
                assert_eq!(question.key, "t:agent");
                break question.id;
            }
            std::thread::yield_now();
        };
        assert!(approvals.answer(id, Decision::Allow));
        assert_eq!(thread.join().expect("join"), Some(Decision::Allow));
        assert!(approvals.pending_questions().is_empty());
        assert!(
            !approvals.answer(id, Decision::Allow),
            "a second click is ignored"
        );
    }

    #[test]
    fn message_requests_on_the_same_socket_reach_the_mail_handler() {
        tauri::async_runtime::block_on(async {
            use brachio_runtime::mailbox::{self, MailRequest, MailResponse};

            let name = format!("mail-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
            let approvals = Approvals::with_mail(
                |_| false,
                |_| {},
                |request| match request {
                    MailRequest::Peers { key } => MailResponse::Error {
                        message: format!("asked by {key}"),
                    },
                    _ => MailResponse::Error {
                        message: "other".to_owned(),
                    },
                },
                super::NoChildTasks,
            );
            let listener = transport::listen(&name).expect("listen");
            tauri::async_runtime::spawn(approvals.serve(listener));

            let answer = mailbox::call(
                &name,
                &MailRequest::Peers {
                    key: "t:agent".to_owned(),
                },
            )
            .await
            .expect("answer");
            assert_eq!(
                answer,
                MailResponse::Error {
                    message: "asked by t:agent".to_owned()
                }
            );
        });
    }

    #[test]
    fn a_blocked_call_is_logged_as_refused_without_a_question() {
        tauri::async_runtime::block_on(async {
            use brachio_runtime::mailbox::{self, MailRequest, MailResponse};

            let (name, _approvals, notices) = start("task1:agent");
            let blocked = |key: &str| MailRequest::ToolBlocked {
                key: key.to_owned(),
                tool: "Read".to_owned(),
                reason: "touches an SSH private key".to_owned(),
            };
            // A terminal the app does not know leaves no record.
            let answer = mailbox::call(&name, &blocked("other:agent")).await;
            assert_eq!(answer.expect("answer"), MailResponse::ToolBlocked);
            assert!(notices.lock().expect("lock").is_empty());

            let answer = mailbox::call(&name, &blocked("task1:agent")).await;
            assert_eq!(answer.expect("answer"), MailResponse::ToolBlocked);
            let seen = notices.lock().expect("lock").clone();
            assert_eq!(
                seen,
                vec![Notice::PolicyDecided {
                    key: "task1:agent".to_owned(),
                    summary: "Read: touches an SSH private key".to_owned(),
                    allowed: false,
                    rule: "blocked credential access".to_owned(),
                }]
            );
        });
    }

    fn check_request() -> brachio_runtime::mailbox::MailRequest {
        brachio_runtime::mailbox::MailRequest::Check {
            key: "t:agent".to_owned(),
            limit: None,
            peek: false,
        }
    }

    type Store = Arc<Mutex<rusqlite::Connection>>;
    /// A socket over a real store holding two unread messages for `t:agent`.
    fn mailbox_over_store(name: &str) -> Store {
        use brachio_runtime::mailbox::{MailMessage, MailRequest, MailResponse};

        let store = Arc::new(Mutex::new(brachio_store::open_in_memory().expect("open")));
        {
            let connection = store.lock().expect("lock");
            for (id, at) in [("m1", 1), ("m2", 2)] {
                brachio_store::send_message(
                    &connection,
                    &brachio_store::NewMessage {
                        id,
                        from_key: "s:agent",
                        to_key: "t:agent",
                        kind: "status",
                        priority: "normal",
                        subject: "hi",
                        body: "",
                        payload_json: None,
                        reply_to: None,
                        request_id: None,
                        created_at_ms: at,
                    },
                )
                .expect("send");
            }
        }
        let reading = Arc::clone(&store);
        let marking = Arc::clone(&store);
        let approvals = Approvals::with_delivery(
            |_| false,
            |_| {},
            move |request| {
                let MailRequest::Check { key, .. } = request else {
                    unreachable!("only check is used");
                };
                let messages = {
                    let connection = reading.lock().expect("lock");
                    brachio_store::peek_next_batch(&connection, &key, 10).expect("peek")
                };
                MailResponse::Messages {
                    messages: messages
                        .into_iter()
                        .map(|message| MailMessage {
                            id: message.id,
                            thread_id: message.thread_id,
                            from: message.from_key,
                            to: message.to_key,
                            from_title: None,
                            kind: message.kind,
                            priority: message.priority,
                            subject: message.subject,
                            body: message.body,
                            payload: None,
                            created_at_ms: message.created_at_ms,
                            read: false,
                        })
                        .collect(),
                    unread_left: 0,
                }
            },
            move |ids| {
                let mut connection = marking.lock().expect("lock");
                brachio_store::mark_read(&mut connection, ids, 50).expect("mark");
            },
            super::NoChildTasks,
        );
        let listener = transport::listen(name).expect("listen");
        tauri::async_runtime::spawn(approvals.serve(listener));
        store
    }

    fn unread_ids(store: &Store) -> Vec<String> {
        let connection = store.lock().expect("lock");
        brachio_store::peek_unread(&connection, "t:agent", 10)
            .expect("peek")
            .into_iter()
            .map(|message| message.id)
            .collect()
    }

    /// Sends a consuming check and reads the answer, leaving the connection open for an ack.
    async fn check_and_receive(name: &str) -> BufReader<Stream> {
        use brachio_runtime::mailbox::MailResponse;
        use brachio_runtime::wire::{read_message, write_message, MAX_MESSAGE, MAX_RESPONSE};

        let mut stream = transport::connect(name).await.expect("connect");
        write_message(&mut stream, &check_request(), MAX_MESSAGE)
            .await
            .expect("send");
        let mut reader = BufReader::new(stream);
        let message = read_message(&mut reader, MAX_RESPONSE)
            .await
            .expect("read")
            .expect("an answer");
        let answer: MailResponse = serde_json::from_slice(&message).expect("decode");
        assert!(
            matches!(answer, MailResponse::Messages { ref messages, unread_left: 0 } if messages.len() == 2)
        );
        reader
    }

    /// Sends `ids` as the acknowledgement and waits until the server has closed the connection,
    /// which it only does after deciding what to mark.
    async fn ack_and_wait_for_close(mut reader: BufReader<Stream>, ids: &[&str]) {
        use brachio_runtime::mailbox::MailRequest;
        use brachio_runtime::wire::{read_message, write_message, MAX_MESSAGE, MAX_RESPONSE};

        let ack = MailRequest::Ack {
            ids: ids.iter().map(|id| (*id).to_owned()).collect(),
        };
        write_message(reader.get_mut(), &ack, MAX_MESSAGE)
            .await
            .expect("ack");
        let closed = tokio::time::timeout(
            Duration::from_secs(30),
            read_message(&mut reader, MAX_RESPONSE),
        )
        .await
        .expect("the server never finished");
        assert!(!matches!(closed, Ok(Some(_))));
    }

    fn unique_name() -> String {
        format!("ack-{}", &uuid::Uuid::new_v4().simple().to_string()[..10])
    }

    #[test]
    fn messages_stay_unread_when_the_client_leaves_without_acknowledging() {
        tauri::async_runtime::block_on(async {
            let name = unique_name();
            let store = mailbox_over_store(&name);

            drop(check_and_receive(&name).await);
            let again = check_and_receive(&name).await;
            assert_eq!(unread_ids(&store), ["m1", "m2"]);
            drop(again);
        });
    }

    #[test]
    fn messages_stay_unread_when_the_acknowledgement_names_other_ids() {
        tauri::async_runtime::block_on(async {
            let name = unique_name();
            let store = mailbox_over_store(&name);

            ack_and_wait_for_close(check_and_receive(&name).await, &["m1", "other"]).await;
            assert_eq!(unread_ids(&store), ["m1", "m2"]);
            ack_and_wait_for_close(check_and_receive(&name).await, &["m1"]).await;
            assert_eq!(unread_ids(&store), ["m1", "m2"]);
        });
    }

    #[test]
    fn messages_are_marked_read_once_the_client_acknowledges_them() {
        tauri::async_runtime::block_on(async {
            let name = unique_name();
            let store = mailbox_over_store(&name);

            ack_and_wait_for_close(check_and_receive(&name).await, &["m2", "m1"]).await;
            assert!(unread_ids(&store).is_empty());
        });
    }

    #[test]
    fn the_cli_helper_acknowledges_after_showing_the_messages() {
        tauri::async_runtime::block_on(async {
            use brachio_runtime::mailbox::MailResponse;

            let name = unique_name();
            let store = mailbox_over_store(&name);

            let shown = std::cell::Cell::new(0);
            brachio_runtime::mailbox::call_with_ack(
                &name,
                &check_request(),
                Duration::from_secs(30),
                |answer| {
                    if let MailResponse::Messages { messages, .. } = answer {
                        shown.set(messages.len());
                    }
                    Ok(())
                },
            )
            .await
            .expect("check");
            assert_eq!(shown.get(), 2);
            assert!(unread_ids(&store).is_empty());
        });
    }

    #[test]
    fn a_wait_stops_looking_once_the_command_hangs_up() {
        tauri::async_runtime::block_on(async {
            use std::sync::atomic::{AtomicU32, Ordering};

            use brachio_runtime::mailbox::{MailRequest, MailResponse};
            use brachio_runtime::wire::{write_message, MAX_MESSAGE};

            let name = format!("wait-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
            let polls = Arc::new(AtomicU32::new(0));
            let counted = Arc::clone(&polls);
            let approvals = Approvals::with_mail(
                |_| false,
                |_| {},
                move |_| {
                    counted.fetch_add(1, Ordering::SeqCst);
                    MailResponse::TasksReported {
                        reported: vec![],
                        pending: vec!["t:agent".to_owned()],
                        timed_out: false,
                    }
                },
                super::NoChildTasks,
            );
            let listener = transport::listen(&name).expect("listen");
            tauri::async_runtime::spawn(approvals.serve(listener));

            let mut stream = transport::connect(&name).await.expect("connect");
            let request = MailRequest::WaitTasks {
                key: "lead:agent".to_owned(),
                all: true,
                timeout_secs: 600,
            };
            write_message(&mut stream, &request, MAX_MESSAGE)
                .await
                .expect("send");
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert_eq!(polls.load(Ordering::SeqCst), 1);
            drop(stream);

            tokio::time::sleep(Duration::from_millis(1500)).await;
            let after_hangup = polls.load(Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(2200)).await;
            assert_eq!(polls.load(Ordering::SeqCst), after_hangup);
        });
    }

    struct StandInChildren {
        created: Arc<Mutex<Vec<ChildRequest>>>,
    }

    impl ChildTasks for StandInChildren {
        fn check(&self, _: &ChildRequest) -> Result<String, String> {
            Ok("lead1111".to_owned())
        }

        fn create(&self, lead_id: String, request: ChildRequest) -> CreateFuture {
            assert_eq!(lead_id, "lead1111");
            self.created.lock().expect("lock").push(request);
            Box::pin(async {
                Ok(ChildTask {
                    key: "child001:agent".to_owned(),
                    title: "Write docs".to_owned(),
                    branch: "write-docs-abc123".to_owned(),
                })
            })
        }
    }

    type Notices = Arc<Mutex<Vec<Notice>>>;
    type Created = Arc<Mutex<Vec<ChildRequest>>>;

    fn start_with_children() -> (String, Arc<Approvals>, Notices, Created) {
        let name = format!("child-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let notices = Arc::new(Mutex::new(Vec::new()));
        let created = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&notices);
        let approvals = Approvals::with_mail(
            |_| false,
            move |notice| sink.lock().expect("lock").push(notice),
            |_| unreachable!("create_task does not use the mail closure"),
            StandInChildren {
                created: Arc::clone(&created),
            },
        );
        let listener = transport::listen(&name).expect("listen");
        tauri::async_runtime::spawn(Arc::clone(&approvals).serve(listener));
        (name, approvals, notices, created)
    }

    fn create_request() -> brachio_runtime::mailbox::MailRequest {
        brachio_runtime::mailbox::MailRequest::CreateTask {
            key: "lead1111:agent".to_owned(),
            title: "Write docs".to_owned(),
            prompt: "Document the API".to_owned(),
            agent: Some("codex".to_owned()),
            base: None,
            after: Vec::new(),
        }
    }

    async fn asked_review(notices: &Arc<Mutex<Vec<Notice>>>) -> (u64, String) {
        let id = first_question(notices).await;
        let review = notices
            .lock()
            .expect("lock")
            .iter()
            .find_map(|notice| match notice {
                Notice::Asked(question) => Some(question.review.clone()),
                _ => None,
            })
            .expect("question");
        (id, review)
    }

    #[test]
    fn an_allowed_task_request_creates_the_task_and_returns_its_key() {
        tauri::async_runtime::block_on(async {
            use brachio_runtime::mailbox::{self, MailResponse};

            let (name, approvals, notices, created) = start_with_children();
            let waiting = tokio::spawn({
                let name = name.clone();
                async move { mailbox::call(&name, &create_request()).await }
            });
            let (id, review) = asked_review(&notices).await;
            assert!(review.starts_with("Create task\n"));
            assert!(review.contains("Document the API"));
            assert!(created.lock().expect("lock").is_empty());
            assert!(approvals.answer(id, Decision::Allow));
            assert_eq!(
                waiting.await.expect("task").expect("answer"),
                MailResponse::TaskCreated {
                    key: "child001:agent".to_owned(),
                    title: "Write docs".to_owned(),
                    branch: "write-docs-abc123".to_owned(),
                }
            );
            let made = created.lock().expect("lock");
            assert_eq!(made.len(), 1);
            assert_eq!(made[0].agent.as_deref(), Some("codex"));
        });
    }

    #[test]
    fn a_denied_task_request_is_refused_and_nothing_is_created() {
        tauri::async_runtime::block_on(async {
            use brachio_runtime::mailbox::{self, MailResponse};

            let (name, approvals, notices, created) = start_with_children();
            let waiting = tokio::spawn({
                let name = name.clone();
                async move { mailbox::call(&name, &create_request()).await }
            });
            let (id, _) = asked_review(&notices).await;
            let denied = Decision::Deny {
                message: "no".to_owned(),
            };
            assert!(approvals.answer(id, denied));
            assert_eq!(
                waiting.await.expect("task").expect("answer"),
                MailResponse::Error {
                    message: "The user did not allow creating the task.".to_owned()
                }
            );
            assert!(created.lock().expect("lock").is_empty());
        });
    }

    #[test]
    fn a_connection_without_the_token_is_dropped_and_one_with_it_is_asked() {
        tauri::async_runtime::block_on(async {
            let (name, approvals, notices, _created) = start_with_children();
            approvals.require_token("secret".to_owned());

            // The app may close the connection before these writes finish.
            let mut stream = transport::connect(&name).await.expect("connect");
            let _ = write_message(&mut stream, &create_request(), MAX_MESSAGE).await;
            let mut stream = transport::connect(&name).await.expect("connect");
            let _ =
                write_message(&mut stream, &json!({ "hook_token": "wrong" }), MAX_MESSAGE).await;
            let _ = write_message(&mut stream, &create_request(), MAX_MESSAGE).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(notices.lock().expect("lock").is_empty());

            let mut stream = transport::connect(&name).await.expect("connect");
            write_message(&mut stream, &json!({ "hook_token": "secret" }), MAX_MESSAGE)
                .await
                .expect("send hello");
            write_message(&mut stream, &create_request(), MAX_MESSAGE)
                .await
                .expect("send request");
            let id = first_question(&notices).await;
            assert!(approvals.answer(id, Decision::Allow));
        });
    }

    #[test]
    fn a_client_that_hangs_up_is_reported_before_its_question_closes() {
        tauri::async_runtime::block_on(async {
            let (name, approvals, notices, created) = start_with_children();
            let mut stream = transport::connect(&name).await.expect("connect");
            write_message(&mut stream, &create_request(), MAX_MESSAGE)
                .await
                .expect("send request");
            let id = first_question(&notices).await;
            drop(stream);
            let deadline = Instant::now() + Duration::from_secs(5);
            while !notices.lock().expect("lock").contains(&Notice::Closed(id)) {
                assert!(Instant::now() < deadline, "question stayed open");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let seen = notices.lock().expect("lock").clone();
            let hung = seen.iter().position(|n| *n == Notice::HungUp(id));
            let closed = seen.iter().position(|n| *n == Notice::Closed(id));
            assert!(hung.is_some() && hung < closed);
            assert!(
                !approvals.answer(id, Decision::Allow),
                "a late click is ignored"
            );
            assert!(created.lock().expect("lock").is_empty());
        });
    }
}
