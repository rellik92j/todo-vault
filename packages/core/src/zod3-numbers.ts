/**
 * zod 3's number checks, which zod 4 tightened (TV-70).
 *
 * Files that loaded before zod 4 must keep loading, and no tool may accept
 * less than it did, so where zod 4's narrower check could refuse a value
 * zod 3 took, these stand in. Not exported from the package index: they are
 * an implementation detail of schema.ts and mcp-server.ts.
 */
import { z } from "zod";

/**
 * zod 3's `z.number().int()`: any integer, however large. zod 4's `.int()`
 * means a *safe* integer and refuses 2^53 and up, so a `rank: 1e16` a person
 * typed would drop the item from every view, and a tool's `offset: 2**60`,
 * which returns an empty page, would be refused. Infinity is still refused,
 * as it is not an integer. The message is the one zod 4 gives for `.int()`.
 *
 * `meta` keeps the JSON Schema zod 3 published, `type: "integer"`, with no
 * `maximum`; zod 4 would write `type: "number"` for a refine, or add
 * `maximum: 9007199254740991` for `.int()`. Chain `.min()`/`.nonnegative()`
 * after it as usual.
 */
export const anyInteger = () =>
  z.number().refine(Number.isInteger, "Invalid input: expected int, received number").meta({ type: "integer" });

/**
 * zod 3's `z.number().nonnegative()`, which accepted `Infinity` (YAML
 * `.inf`). zod 4's `z.number()` refuses it, so an `estimate: .inf` that
 * loaded before would not. The issues raised are the ones zod 4 raises for
 * `z.number().nonnegative()`, so the error text is unchanged from theirs. NaN
 * is refused, as both majors refuse it. The JSON Schema is zod 3's.
 */
export const nonnegativeNumber = () =>
  z
    .any()
    .superRefine((v, ctx) => {
      if (typeof v !== "number" || Number.isNaN(v)) {
        ctx.addIssue({ code: "invalid_type", expected: "number", input: v });
      } else if (v < 0) {
        ctx.addIssue({ code: "too_small", origin: "number", minimum: 0, inclusive: true, input: v });
      }
    })
    .meta({ type: "number", minimum: 0 }) as unknown as z.ZodType<number, number>;
