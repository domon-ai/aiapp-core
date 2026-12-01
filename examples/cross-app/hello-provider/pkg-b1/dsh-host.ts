// Provider B1 pure DSH host plugin export alias (v1.0.0).
// Re-exports `./host.ts` so both `host` and `dsh-host` resolve to the same
// real DSH Cordis plugin implementation without legacy `default.services`.

export {
  name,
  apply,
  type GreetInput,
  type HostCallContext,
  type ProviderGreetResult,
} from "./host.ts";
