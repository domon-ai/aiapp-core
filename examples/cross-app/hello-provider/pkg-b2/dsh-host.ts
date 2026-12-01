// Provider B2 pure DSH host plugin export alias (v1.0.1).
// Re-exports `./host.ts` for symmetry with pkg-b1.

export {
  name,
  apply,
  type GreetInput,
  type HostCallContext,
  type ProviderGreetResult,
} from "./host.ts";
