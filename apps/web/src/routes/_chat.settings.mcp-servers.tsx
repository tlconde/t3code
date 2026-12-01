import { createFileRoute } from "@tanstack/react-router";

import { SharedMcpOAuthSettings } from "../components/settings/SharedMcpOAuthSettings";

export const Route = createFileRoute("/_chat/settings/mcp-servers")({
  component: SharedMcpOAuthSettings,
});
