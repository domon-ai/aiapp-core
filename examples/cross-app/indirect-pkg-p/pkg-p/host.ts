// Host export of shared-pkg-p@1.0.0, depending on component-x@1.0.0#helper.
import { formatWithX } from "aiapp:dep/component-x/helper";

export interface GreetInput {
  name?: unknown;
}

const host = {
  services: {
    greet: async (input: unknown): Promise<{ message: string }> => {
      const rawName = (input as GreetInput | null | undefined)?.name;
      const name =
        typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "world";
      return {
        message: formatWithX(name),
      };
    },
  },
};

export default host;
