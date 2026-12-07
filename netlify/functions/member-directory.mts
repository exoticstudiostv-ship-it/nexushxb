import { admin, type User } from "@netlify/identity";
import { eq } from "drizzle-orm";
import { addMissingCreatorProfiles, creatorProfileFields } from "../../db/creator-directory.js";
import { db } from "../../db/index.js";
import { creatorProfiles } from "../../db/schema.js";

export const config = { background: true };

function directoryProfile(user: User) {
  const joined = new Date(user.createdAt || "");
  const metadata = user.userMetadata;
  return {
    userId: user.id,
    ...creatorProfileFields(user.name || metadata?.full_name || metadata?.name, metadata?.creative_role, metadata?.bio),
    updatedAt: Number.isNaN(joined.valueOf()) ? undefined : joined,
  };
}

async function addConfirmedMember({ user }: { user: User }) {
  if (!user.id || !user.confirmedAt) return;
  try {
    await addMissingCreatorProfiles([directoryProfile(user)]);
  } catch {
    console.error("Could not add member to the creator directory.");
  }
}

export default {
  userSignup: addConfirmedMember,
  userLogin: addConfirmedMember,
  userModified: addConfirmedMember,
  async userDeleted({ user }: { user: User }) {
    if (user.id) await db.delete(creatorProfiles).where(eq(creatorProfiles.userId, user.id));
  },
  async deploySucceeded() {
    const perPage = 50;
    for (let page = 1; ; page++) {
      const members = await admin.listUsers({ page, perPage });
      await addMissingCreatorProfiles(members.filter((user) => user.id && user.confirmedAt).map(directoryProfile));
      if (members.length < perPage) break;
    }
  },
};
