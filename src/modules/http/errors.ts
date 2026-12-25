import { z } from "zod";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const fields = [
      ...new Set(
        result.error.issues.map(({ path }) => path.join(".") || "body"),
      ),
    ];
    throw new ApiError(
      400,
      "INVALID_INPUT",
      `Invalid input in ${fields.join(", ")}.`,
    );
  }
  return result.data;
}
