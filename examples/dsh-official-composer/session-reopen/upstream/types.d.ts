// Ambient type declarations for tsc when type-checking extracted upstream files
// without modifying parent tsconfig.json or package.json.

declare module '@deepseek-ai/dsh-llm' {
  export type ToolCallId = string;
  export interface TokenUsage {
    inputTokens?: number;
    outputTokens?: number;
    [key: string]: unknown;
  }
  export interface LlmFailure {
    message: string;
    code?: string;
    [key: string]: unknown;
  }
  export interface ToolSchema {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    [key: string]: unknown;
  }
  export interface LlmCallConfig {
    model?: string;
    [key: string]: unknown;
  }
  export interface LlmCallConfigAdapterDefaults {
    [key: string]: unknown;
  }
  export interface SystemPromptUpdate {
    [key: string]: unknown;
  }
  export interface AssistantStreamRecord {
    [key: string]: unknown;
  }
  export interface UserMessage {
    role: 'user';
    content: unknown;
    [key: string]: unknown;
  }
  export interface DeveloperMessage {
    role: 'developer';
    content: unknown;
    [key: string]: unknown;
  }
  export interface SystemMessage {
    role: 'system';
    content: unknown;
    [key: string]: unknown;
  }
  export interface AssistantMessage {
    role: 'assistant';
    content: unknown;
    [key: string]: unknown;
  }
  export interface ToolResultMessage {
    role: 'tool';
    toolCallId?: ToolCallId;
    content: unknown;
    [key: string]: unknown;
  }
  export type Message =
    | UserMessage
    | DeveloperMessage
    | SystemMessage
    | AssistantMessage
    | ToolResultMessage;
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  export interface TypertResource<_T = unknown> {
    [key: string]: unknown;
  }
}
