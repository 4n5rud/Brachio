import { expect, test, vi } from "vitest";
import { forkTask } from "./checkpoints";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

test("forking asks the core for a task at the latest restore point and returns it", async () => {
  invoke.mockResolvedValue({ id: "new-task" });
  const created = await forkTask("task-1", "Login (fork)", "forked from Login");
  expect(invoke).toHaveBeenCalledWith("fork_task", { taskId: "task-1", title: "Login (fork)", handoff: "forked from Login" });
  expect(created).toMatchObject({ id: "new-task" });
});

test("a task with no restore point fails with the core's reason", async () => {
  invoke.mockRejectedValue("There is no restore point to fork from yet.");
  await expect(forkTask("task-1", "t", "h")).rejects.toContain("no restore point");
});
