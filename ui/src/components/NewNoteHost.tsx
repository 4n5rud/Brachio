import { Show } from "solid-js";
import { t } from "../i18n";
import { newNoteRequest, noteFileName, reportNoteCreated, requestNewNote } from "../lib/notes";
import { noteRecentFile } from "../lib/recent-files";
import { requestContentTab } from "../lib/tab-request";
import { pushToast } from "../lib/toasts";
import { createTaskEntry } from "../lib/workspace";
import { NameDialog } from "./NameDialog";

export function NewNoteHost() {
  return <Show when={newNoteRequest()} keyed>
    {(request) => <NameDialog title={t("markdown.newNote")} label={t("files.nameLabel")}
      initial={request.initial} confirmLabel={t("files.create")} onClose={() => requestNewNote(undefined)}
      onSubmit={(title) => {
        requestNewNote(undefined);
        void createTaskEntry(request.taskId, request.folder ?? "", noteFileName(title), false)
          .then((path) => {
            reportNoteCreated(request.taskId, path);
            noteRecentFile(request.taskId, path);
            requestContentTab({ taskId: request.taskId, kind: "file", target: path });
          })
          .catch((error: unknown) => pushToast({ tone: "error", title: t("files.createFailed"), message: String(error) }));
      }} />}
  </Show>;
}
