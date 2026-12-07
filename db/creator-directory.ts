import { db } from "./index.js";
import { creatorProfiles } from "./schema.js";

function profileText(value: unknown, max: number) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function creatorProfileFields(name: unknown, role: unknown, bio: unknown) {
  return {
    displayName: profileText(name, 60) || "Nexus member",
    creativeRole: profileText(role, 60) || "Creator",
    bio: profileText(bio, 500),
  };
}

export async function addMissingCreatorProfiles(profiles: (typeof creatorProfiles.$inferInsert)[]) {
  if (profiles.length) await db.insert(creatorProfiles).values(profiles).onConflictDoNothing();
}
