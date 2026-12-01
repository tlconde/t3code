import type { EnvironmentId, SharedMcpOAuthStatus } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError } from "../../state/query";
import { sharedMcpOAuth } from "../../state/sharedMcpOAuth";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatExpiresInLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import {
  sharedMcpOAuthTarget,
  sharedMcpSignInControls,
  sharedMcpSignInGroups,
  type SharedMcpSignInEntry,
} from "./sharedMcpOAuth.logic";

type Attempt = {
  readonly connectionId: string;
  readonly attemptId: string;
  readonly authorizationUrl: string | null;
};

function statusLabel(state: SharedMcpOAuthStatus["state"], gt: ReturnType<typeof useGT>): string {
  switch (state) {
    case "unmanaged":
    case "signed_out":
      return gt("Signed out", { $context: "MCP server sign-in" });
    case "pending":
      return gt("Waiting for sign-in");
    case "connected":
      return gt("Connected", { $context: "MCP server sign-in" });
    case "reauth_required":
      return gt("Sign-in required");
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

function blockLabel(entry: SharedMcpSignInEntry, gt: ReturnType<typeof useGT>): string | null {
  switch (entry.blocked) {
    case null:
      return null;
    case "authorization-header":
      return gt(
        "This server sends its own Authorization header, so it does not use shared sign-in.",
      );
    case "variable-url":
      return gt("This server's address uses a variable, so shared sign-in is not available.");
    default: {
      const exhaustive: never = entry.blocked;
      return exhaustive;
    }
  }
}

export function SharedMcpOAuthSettings() {
  const gt = useGT();
  const { targets, connectedEnvironments, scope } = useSettingsScope();
  const projectScope = scope.kind === "project" || scope.kind === "checkout";
  const groups = sharedMcpSignInGroups(
    connectedEnvironments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      settings: environment.serverConfig?.settings ?? null,
    })),
    targets.map((target) => ({
      environmentId: target.environmentId,
      projectId: target.projectId,
    })),
  );
  const listed = groups.filter((group) => group.entries.length > 0);
  const waiting =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((environment) => environment.serverConfig === null);

  return (
    <SettingsPageContainer>
      <SettingsSection id="mcp-servers" title={gt("MCP servers")}>
        <p className="px-3 pt-3 text-sm text-muted-foreground sm:px-4">
          <T>
            Sign in once here. Agents on this environment then share that connection. Add a server
            by asking an agent, or in the environment settings file.
          </T>
        </p>
        {connectedEnvironments.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
            <T>Connect an environment to sign in to its MCP servers.</T>
          </p>
        ) : waiting ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4" role="status">
            <T>Loading MCP servers…</T>
          </p>
        ) : listed.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
            <T>No HTTP MCP servers on this target.</T>
          </p>
        ) : (
          listed.map((group) => (
            <div key={`${group.environmentId}:${group.label}`} className="min-w-0">
              {listed.length > 1 ? (
                <h3 className="px-3 pt-3 text-xs font-medium text-muted-foreground sm:px-4">
                  {group.label}
                </h3>
              ) : null}
              {group.entries.map((entry) => (
                <SharedMcpServerSignIn
                  key={`${group.environmentId}:${entry.projectId ?? ""}:${entry.name}`}
                  environmentId={group.environmentId}
                  entry={entry}
                  ownership={
                    projectScope ? (entry.projectId === undefined ? "inherited" : "project") : null
                  }
                />
              ))}
            </div>
          ))
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

export function SharedMcpServerSignIn({
  environmentId,
  entry,
  ownership,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: SharedMcpSignInEntry;
  readonly ownership: "project" | "inherited" | null;
}) {
  const gt = useGT();
  const formId = useId();
  const refreshKey = useId();
  const allowed = useAtomValue(sharedMcpOAuth.start.permissionAtom(environmentId));
  const readStatus = useAtomCommand(sharedMcpOAuth.status, { reportFailure: false });
  const start = useAtomCommand(sharedMcpOAuth.start, { reportFailure: false });
  const complete = useAtomCommand(sharedMcpOAuth.complete, { reportFailure: false });
  const cancel = useAtomCommand(sharedMcpOAuth.cancel, { reportFailure: false });
  const disconnect = useAtomCommand(sharedMcpOAuth.disconnect, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [status, setStatus] = useState<SharedMcpOAuthStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [phase, setPhase] = useState<"idle" | "starting" | "finishing">("idle");
  const [failure, setFailure] = useState<string | null>(null);
  const generation = useRef(0);
  const readId = useRef(0);
  const target = sharedMcpOAuthTarget(entry);
  const blocked = blockLabel(entry, gt);

  const refreshStatus = useEffectEvent(async (quiet = false) => {
    if (entry.blocked !== null) return;
    if (quiet && phase !== "idle") return;
    const current = quiet ? generation.current : ++generation.current;
    const id = ++readId.current;
    const result = await readStatus({ environmentId, input: target });
    if (current !== generation.current || id !== readId.current) return;
    if (result._tag === "Failure") {
      setStatusError(formatEnvironmentQueryError(result.cause));
      return;
    }
    setStatusError(null);
    setStatus(result.value);
    if (dialogOpen && result.value.state === "connected") {
      readId.current += 1;
      setAttempt(null);
      setDialogOpen(false);
      setCallbackUrl("");
      toastManager.add({
        type: "success",
        title: gt("Signed in to {server}", { server: entry.name }),
      });
      return;
    }
    if (!dialogOpen && result.value.state !== "pending") setAttempt(null);
  });

  useLiveRefresh(entry.blocked === null ? () => void refreshStatus() : null, {
    key: `shared-mcp-oauth:${refreshKey}`,
    intervalMs: null,
    refreshOnShow: true,
  });

  const applyStatus = (next: SharedMcpOAuthStatus) => {
    readId.current += 1;
    setStatus(next);
    setStatusError(null);
    if (next.state !== "pending") setAttempt(null);
  };
  const begin = async () => {
    if (attempt?.authorizationUrl !== null && attempt !== null && status?.state === "pending") {
      setDialogOpen(true);
      setFailure(null);
      return;
    }
    const current = ++generation.current;
    setPhase("starting");
    setFailure(null);
    setCallbackUrl("");
    const result = await start({ environmentId, input: target });
    if (current !== generation.current) return;
    setPhase("idle");
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause));
      setDialogOpen(true);
      return;
    }
    applyStatus(result.value);
    if (
      result.value.authorizationUrl !== null &&
      result.value.attemptId !== null &&
      result.value.connectionId !== null
    ) {
      setAttempt({
        connectionId: result.value.connectionId,
        attemptId: result.value.attemptId,
        authorizationUrl: result.value.authorizationUrl,
      });
      setDialogOpen(true);
      return;
    }
    setDialogOpen(false);
    if (result.value.state === "connected") {
      toastManager.add({
        type: "success",
        title: gt("Signed in to {server}", { server: entry.name }),
      });
    }
  };
  const finish = async () => {
    if (attempt === null || callbackUrl.trim().length === 0) return;
    const current = generation.current;
    setPhase("finishing");
    const result = await complete({
      environmentId,
      input: {
        ...target,
        connectionId: attempt.connectionId,
        attemptId: attempt.attemptId,
        callbackUrl: callbackUrl.trim(),
      },
    });
    if (current !== generation.current) return;
    setPhase("idle");
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause));
      return;
    }
    applyStatus(result.value);
    setDialogOpen(false);
    setCallbackUrl("");
    if (result.value.state === "connected") {
      toastManager.add({
        type: "success",
        title: gt("Signed in to {server}", { server: entry.name }),
      });
    }
  };
  const cancelAttempt = async () => {
    const current = ++generation.current;
    setPhase("starting");
    setFailure(null);
    let pending = attempt;
    if (pending === null) {
      const started = await start({ environmentId, input: target });
      if (current !== generation.current) return;
      if (started._tag === "Failure") {
        setPhase("idle");
        setFailure(formatEnvironmentQueryError(started.cause));
        return;
      }
      applyStatus(started.value);
      if (started.value.attemptId === null || started.value.connectionId === null) {
        setPhase("idle");
        setDialogOpen(false);
        return;
      }
      pending = {
        connectionId: started.value.connectionId,
        attemptId: started.value.attemptId,
        authorizationUrl: started.value.authorizationUrl,
      };
    }
    const result = await cancel({
      environmentId,
      input: {
        ...target,
        connectionId: pending.connectionId,
        attemptId: pending.attemptId,
      },
    });
    if (current !== generation.current) return;
    setPhase("idle");
    setDialogOpen(false);
    setCallbackUrl("");
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause));
      setDialogOpen(true);
      return;
    }
    applyStatus(result.value);
  };
  const disconnectServer = async () => {
    if (status === null || status.connectionId === null) return;
    const current = ++generation.current;
    setPhase("starting");
    setFailure(null);
    const result = await disconnect({
      environmentId,
      input: { ...target, connectionId: status.connectionId },
    });
    if (current !== generation.current) return;
    setPhase("idle");
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause));
      return;
    }
    applyStatus(result.value);
  };
  const closeDialog = () => {
    const refresh = phase === "starting";
    generation.current += 1;
    setPhase("idle");
    setDialogOpen(false);
    setFailure(null);
    if (refresh) void refreshStatus();
  };

  const controls = sharedMcpSignInControls({
    state: status?.state ?? null,
    enabled: entry.enabled,
    allowed,
  });
  const busy = phase !== "idle";
  const waiting = status === null && statusError === null && blocked === null;
  const url = attempt?.authorizationUrl ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the browser finishes sign-in on the server, and nothing pushes that status to this dialog
  useEffect(() => {
    if (!dialogOpen || url === null) return;
    const timer = setInterval(() => void refreshStatus(true), 500);
    return () => clearInterval(timer);
  }, [dialogOpen, url]);
  const expiry =
    status?.state === "connected" && status.expiresAt !== null
      ? formatExpiresInLabel(new Date(status.expiresAt).toISOString())
      : null;
  const reason =
    controls.reason === "permission"
      ? gt("This connection needs the Manage providers permission.")
      : controls.reason === "off"
        ? gt("This server is off.")
        : null;

  return (
    <div className="min-w-0 px-3 py-3 sm:px-4">
      <div className="flex min-w-0 flex-col gap-2">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-medium text-foreground">{entry.name}</h3>
          <p className="truncate text-xs text-muted-foreground">{entry.url}</p>
          {ownership === "project" ? (
            <p className="text-xs text-muted-foreground">
              <T>This project</T>
            </p>
          ) : ownership === "inherited" ? (
            <p className="text-xs text-muted-foreground">
              <T>All projects</T>
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground" role="status">
            {blocked ??
              (waiting
                ? gt("Checking sign-in…")
                : statusError !== null
                  ? statusError
                  : status === null
                    ? gt("Checking sign-in…")
                    : statusLabel(status.state, gt))}
            {expiry !== null ? <span className="ms-2">{expiry}</span> : null}
          </p>
          {reason !== null && blocked === null ? (
            <p className="text-xs text-muted-foreground">{reason}</p>
          ) : null}
          {failure !== null && !dialogOpen ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {failure}
            </p>
          ) : null}
        </div>
        {blocked === null ? (
          <div className="flex flex-wrap gap-2">
            {controls.signIn ? (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt("Sign in to {server}", { server: entry.name })}
                disabled={busy || !allowed || !entry.enabled || waiting}
                onClick={() => void begin()}
              >
                <T>Sign in</T>
              </Button>
            ) : null}
            {controls.cancel ? (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt("Cancel sign-in to {server}", { server: entry.name })}
                disabled={busy || !allowed}
                onClick={() => void cancelAttempt()}
              >
                <T>Cancel</T>
              </Button>
            ) : null}
            {controls.disconnect ? (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt("Disconnect {server}", { server: entry.name })}
                disabled={busy || !allowed || status === null || status.connectionId === null}
                onClick={() => void disconnectServer()}
              >
                <T>Disconnect</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{gt("Sign in to {server}", { server: entry.name })}</DialogTitle>
            <DialogDescription>
              <T>Approve access in your browser. This dialog closes when you are signed in.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {phase === "starting" ? (
              <p className="text-sm text-muted-foreground">
                <T>Starting the sign-in…</T>
              </p>
            ) : null}
            {url !== null ? (
              <form
                id={formId}
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void finish();
                }}
              >
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void ensureLocalApi().shell.openExternal(url)}
                  >
                    <ExternalLinkIcon aria-hidden />
                    <T>Open sign-in page</T>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => copyToClipboard(url)}
                  >
                    {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                    <T>Copy link</T>
                  </Button>
                </div>
                <label className="grid gap-1.5 text-sm">
                  <T>Fallback for a remote or headless browser: paste the address it opened</T>
                  <Input
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={callbackUrl}
                    maxLength={16_384}
                    disabled={phase === "finishing"}
                    onChange={(event) => setCallbackUrl(event.target.value)}
                  />
                </label>
              </form>
            ) : null}
            {failure !== null ? (
              <p role="alert" className="mt-3 text-sm text-destructive-foreground">
                {failure}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button variant="outline" onClick={closeDialog}>
              <T>Close</T>
            </Button>
            {url === null && failure !== null ? (
              <Button onClick={() => void begin()}>
                <T>Try again</T>
              </Button>
            ) : (
              <Button
                type="submit"
                form={formId}
                disabled={url === null || phase === "finishing" || callbackUrl.trim().length === 0}
              >
                <T>Finish sign-in</T>
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
