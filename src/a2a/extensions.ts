/**
 * A2A protocol extensions advertised by this gateway.
 *
 * ACP has no standard way to ask a human for permission mid-turn, so the
 * approval handshake is carried inside standard A2A primitives
 * (`TASK_STATE_INPUT_REQUIRED` + `DataPart`). Declaring the convention as an
 * extension is what makes it discoverable to standard clients.
 */

export const APPROVAL_EXTENSION_URI = "urn:agent-gateway:ext:approval:v1";

export interface AgentExtension {
  uri: string;
  description: string;
  required: boolean;
  params?: Record<string, unknown>;
}

export const GATEWAY_EXTENSIONS: AgentExtension[] = [
  {
    uri: APPROVAL_EXTENSION_URI,
    description:
      "当任务进入 TASK_STATE_INPUT_REQUIRED 时，status.message 携带 approval_request DataPart；" +
      "调用方以同一 taskId 回发 approval_response DataPart 即可续跑。",
    required: false,
    params: {
      requestPartType: "approval_request",
      responsePartType: "approval_response",
      states: ["TASK_STATE_INPUT_REQUIRED"],
    },
  },
];

export const GATEWAY_EXTENSION_URIS: string[] = GATEWAY_EXTENSIONS.map((item) => item.uri);
