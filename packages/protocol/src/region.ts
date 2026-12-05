import { z } from "zod";

// The region a consuming app asks for per call, as the first segment of a
// relayed path: `/eu/openai/responses` (ADR 0037). The gateway relays the
// call to the provider in that region, or answers `region_not_served`.

/**
 * A region label: a lowercase letter, then 1 to 30 lowercase letters,
 * digits or hyphens, such as `eu`. A first segment that is not a label is
 * not a region prefix.
 */
export const regionSchema = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
