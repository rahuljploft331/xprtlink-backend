import { describe, expect, it } from "vitest";
import { toExpertPublicDto, toExpertMeDto } from "./expert.mapper.js";

const expert = { id: "e1", userId: "u1", firstName: "A", lastName: "B", ratingCount: 0, consultationRateCents: 1000 };

describe("toExpertPublicDto isOwnProfile", () => {
  it("is true only when the viewer owns the expert profile", () => {
    expect(toExpertPublicDto(expert, { viewerUserId: "u1" }).isOwnProfile).toBe(true);
    expect(toExpertPublicDto(expert, { viewerUserId: "u2" }).isOwnProfile).toBe(false);
    expect(toExpertPublicDto(expert).isOwnProfile).toBe(false);
  });

  it("is true on the expert's own /me DTO", () => {
    expect(toExpertMeDto(expert, { user: { id: "u1" } }).isOwnProfile).toBe(true);
  });
});
