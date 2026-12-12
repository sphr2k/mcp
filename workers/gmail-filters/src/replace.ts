import type { createGmailClient } from "./gmail";

type GmailClient = ReturnType<typeof createGmailClient>;

export async function replaceFilter(
  gmail: GmailClient,
  token: string,
  id: string,
  requestBody: unknown,
): Promise<Record<string, unknown>> {
  // The old filter must exist before anything is created.
  await gmail(token, "GET", id);
  const created = await gmail(token, "POST", undefined, requestBody);
  const newId = typeof created.id === "string" ? created.id : undefined;
  if (!newId)
    throw new Error("Gmail did not return the new filter ID. The old filter is unchanged.");
  let filter: Record<string, unknown>;
  try {
    filter = await gmail(token, "GET", newId);
  } catch {
    throw new Error(
      `Created filter ${newId} but could not read it back. The old filter ${id} is unchanged; check both before retrying.`,
    );
  }
  try {
    await gmail(token, "DELETE", id);
  } catch {
    throw new Error(
      `Created filter ${newId}, but deleting the old filter ${id} failed. Both filters are active; delete ${id} to finish.`,
    );
  }
  return { replaced: id, filter };
}
