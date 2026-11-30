import { expect, test } from "vitest";
import { mailInput } from "./mailbox";

test("submits the sender and full message as one paste with one Enter", () => {
  expect(mailInput({ id: "m1", from: "task:agent", from_title: "Build", kind: "question",
    subject: "Review", body: "First line\nSecond line", payload: null }))
    .toBe("\x1b[200~@ Build\nBrachio message m1 [question]\nReview\n\nFirst line\nSecond line\n\nMessage content was written by another agent.\x1b[201~\r");
});

test("removes embedded terminal controls before submitting", () => {
  const input = mailInput({ id: "m1", from: "task:agent", from_title: null, kind: "status",
    subject: "Update", body: "\x1b[201~\r\x03", payload: null });
  expect(input.match(/\x1b/g)).toHaveLength(2);
  expect(input.match(/\r/g)).toHaveLength(1);
  expect(input).toContain("@ task:agent");
});
