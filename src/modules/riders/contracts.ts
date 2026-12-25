import { z } from "zod";

const maxRedisLatitude = 85.05112878;
export const coordinates = z.strictObject({
  lat: z.number().min(-maxRedisLatitude).max(maxRedisLatitude),
  lng: z.number().min(-180).max(180),
});

export type Coordinates = z.infer<typeof coordinates>;
