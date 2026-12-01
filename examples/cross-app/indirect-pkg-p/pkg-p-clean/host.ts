// Clean host export of shared-pkg-p@1.0.1 (does not depend on component-x).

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
        message: "Clean host v1.0.1: " + name,
      };
    },
  },
};

export default host;
