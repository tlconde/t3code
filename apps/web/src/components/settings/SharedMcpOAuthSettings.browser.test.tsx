import { EnvironmentId, McpServerName, ProjectId } from "@t3tools/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { SharedMcpServerSignIn } from "./SharedMcpOAuthSettings";
import type { SharedMcpSignInEntry } from "./sharedMcpOAuth.logic";

const setup = vi.hoisted(() => ({
  allowed: true,
  calls: [] as Array<{ label: string; input: unknown }>,
  status: {
    connectionId: null as string | null,
    state: "signed_out" as "signed_out" | "pending" | "connected" | "reauth_required" | "unmanaged",
    expiresAt: null as number | null,
    attemptId: null as string | null,
    authorizationUrl: null as string | null,
  },
  openExternal: vi.fn(async () => undefined),
}));

vi.mock(import("../../state/sharedMcpOAuth"), async () => {
  const { Atom: AtomImpl } = await import("effect/reactivity");
  const allowed = AtomImpl.make(true);
  const denied = AtomImpl.make(false);
  const command = (label: string) => ({
    label,
    permissionAtom: () => (setup.allowed ? allowed : denied),
  });
  return {
    sharedMcpOAuth: {
      status: command("status"),
      start: command("start"),
      complete: command("complete"),
      cancel: command("cancel"),
      disconnect: command("disconnect"),
    },
  } as never;
});
vi.mock(import("../../state/use-atom-command"), (() => ({
  useAtomCommand: (command: { label: string }) => async (value: { input: unknown }) => {
    setup.calls.push({ label: command.label, input: value.input });
    if (command.label === "start") {
      setup.status = {
        connectionId: "connection-1",
        state: "pending",
        expiresAt: null,
        attemptId: "attempt-1",
        authorizationUrl: "https://auth.example.test/authorize",
      };
      return { _tag: "Success", value: setup.status };
    }
    if (command.label === "complete") {
      setup.status = {
        connectionId: "connection-1",
        state: "connected",
        expiresAt: null,
        attemptId: null,
        authorizationUrl: null,
      };
      return { _tag: "Success", value: setup.status };
    }
    if (command.label === "cancel" || command.label === "disconnect") {
      setup.status = {
        connectionId: "connection-1",
        state: "signed_out",
        expiresAt: null,
        attemptId: null,
        authorizationUrl: null,
      };
      return { _tag: "Success", value: setup.status };
    }
    return { _tag: "Success", value: setup.status };
  },
})) as never);
vi.mock(import("../../localApi"), (() => ({
  ensureLocalApi: () => ({ shell: { openExternal: setup.openExternal } }),
})) as never);

const environmentId = EnvironmentId.make("env-a");
const entry = (patch?: Partial<SharedMcpSignInEntry>): SharedMcpSignInEntry => ({
  name: McpServerName.make("tracker"),
  url: "https://mcp.example.test/tracker",
  enabled: true,
  blocked: null,
  ...patch,
});

function renderRow(row: SharedMcpSignInEntry, width = "390px") {
  const container = document.createElement("div");
  container.style.width = width;
  return render(
    <RegistryProvider>
      <SharedMcpServerSignIn environmentId={environmentId} entry={row} ownership={null} />
    </RegistryProvider>,
    { container },
  );
}

it("hides the actions behind the missing permission", async () => {
  setup.allowed = false;
  setup.calls = [];
  await using screen = await renderRow(entry());
  await expect
    .element(screen.getByText("This connection needs the Manage providers permission."))
    .toBeInTheDocument();
  const signIn = screen.getByRole("button", { name: "Sign in to tracker" }).element();
  if (!(signIn instanceof HTMLButtonElement)) throw new Error("Expected the sign-in button.");
  expect(signIn.disabled).toBe(true);
});

it("signs in from the pasted callback, then disconnects", async () => {
  setup.allowed = true;
  setup.calls = [];
  setup.status = {
    connectionId: null,
    state: "signed_out",
    expiresAt: null,
    attemptId: null,
    authorizationUrl: null,
  };
  await using screen = await renderRow(entry());
  await expect.element(screen.getByText("Signed out")).toBeInTheDocument();
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(390);

  await userEvent.click(screen.getByRole("button", { name: "Sign in to tracker" }));
  await expect.element(page.getByRole("dialog")).toBeInTheDocument();
  await expect.element(screen.getByText("Waiting for sign-in")).toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Open sign-in page" }));
  expect(setup.openExternal).toHaveBeenCalledWith("https://auth.example.test/authorize");
  const callback = page.getByRole("textbox", {
    name: "Fallback for a remote or headless browser: paste the address it opened",
  });
  await userEvent.fill(
    callback,
    "http://127.0.0.1:3773/oauth/shared-mcp/callback?code=synthetic&state=synthetic",
  );
  // The dialog's inert layer sits over the footer button; submitting the form is the same action.
  const field = callback.element();
  if (!(field instanceof HTMLInputElement) || field.form === null) {
    throw new Error("Expected the callback field.");
  }
  const form = field.form;
  await act(() => form.requestSubmit());
  await expect.element(screen.getByText("Connected")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Disconnect tracker" }));
  await expect.element(screen.getByText("Signed out")).toBeInTheDocument();
  expect(setup.calls.map((call) => call.label)).toEqual([
    "status",
    "start",
    "complete",
    "disconnect",
  ]);
});

it("closes as connected when sign-in finishes without pasting", async () => {
  setup.allowed = true;
  setup.calls = [];
  setup.status = {
    connectionId: null,
    state: "signed_out",
    expiresAt: null,
    attemptId: null,
    authorizationUrl: null,
  };
  await using screen = await renderRow(entry());
  await userEvent.click(screen.getByRole("button", { name: "Sign in to tracker" }));
  await expect.element(page.getByRole("dialog")).toBeInTheDocument();
  setup.status = {
    connectionId: "connection-1",
    state: "connected",
    expiresAt: null,
    attemptId: null,
    authorizationUrl: null,
  };
  await expect.element(screen.getByText("Connected")).toBeInTheDocument();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(setup.calls.some((call) => call.label === "complete")).toBe(false);
});

it("cancels a pending sign-in that was started earlier", async () => {
  setup.allowed = true;
  setup.calls = [];
  setup.status = {
    connectionId: "connection-1",
    state: "pending",
    expiresAt: null,
    attemptId: null,
    authorizationUrl: null,
  };
  await using screen = await renderRow(entry());
  await expect
    .element(screen.getByRole("button", { name: "Cancel sign-in to tracker" }))
    .toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Cancel sign-in to tracker" }));
  await expect.element(screen.getByText("Signed out")).toBeInTheDocument();
  expect(setup.calls.map((call) => call.label)).toEqual(["status", "start", "cancel"]);
});

it("offers sign-in and disconnect when the server asks for a new sign-in", async () => {
  setup.allowed = true;
  setup.calls = [];
  setup.status = {
    connectionId: "connection-1",
    state: "reauth_required",
    expiresAt: null,
    attemptId: null,
    authorizationUrl: null,
  };
  await using screen = await renderRow(entry());
  await expect.element(screen.getByText("Sign-in required")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Sign in to tracker" }).element()).toBeTruthy();
  expect(screen.getByRole("button", { name: "Disconnect tracker" }).element()).toBeTruthy();
});

it("starts sign-in for the project's own server", async () => {
  setup.allowed = true;
  setup.calls = [];
  setup.status = {
    connectionId: null,
    state: "unmanaged",
    expiresAt: null,
    attemptId: null,
    authorizationUrl: null,
  };
  const projectId = ProjectId.make("project-a");
  await using screen = await renderRow(entry({ projectId }), "390px");
  await userEvent.click(screen.getByRole("button", { name: "Sign in to tracker" }));
  expect(setup.calls.find((call) => call.label === "start")?.input).toEqual({
    name: "tracker",
    projectId,
  });
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(390);
});
