"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { randomBytes } from "crypto";
import { prisma } from "@/lib/db";
import { requirePublisher } from "@/lib/dal";
import { absoluteUrl } from "@/lib/url";
import { encryptSecret, decryptSecret } from "@/lib/crypto";
import {
  listS3Objects,
  completeS3MultipartUpload,
  abortS3MultipartUpload,
} from "@/lib/storage/s3";
import { postBuildComment } from "@/lib/github";
import {
  openS3Upload,
  openGDriveUpload,
  s3CredsFor,
  publishBuild,
  replaceApk,
  type UploadTarget,
  type S3UploadTarget,
} from "@/lib/buildPublish";
import { getGithubToken, NO_GITHUB_TOKEN_MESSAGE } from "@/lib/githubToken";
import { removeStoredObject } from "@/lib/storage/removeObject";
import { storageErrorMessage } from "@/lib/storage/errors";
import { listDistributionFolderFiles } from "@/lib/storage/gdrive";
import {
  S3ConnectionSchema,
  BuildFormSchema,
  ReplaceApkSchema,
  TicketRefSchema,
  type FormState,
} from "@/app/lib/definitions";
import type { S3Credentials } from "@/lib/storage/s3";

export async function addS3Connection(
  _state: FormState,
  formData: FormData
): Promise<FormState> {
  await requirePublisher();

  const validated = S3ConnectionSchema.safeParse({
    name: formData.get("name"),
    accessKeyId: formData.get("accessKeyId"),
    secretAccessKey: formData.get("secretAccessKey"),
    region: formData.get("region"),
    bucket: formData.get("bucket"),
    endpoint: formData.get("endpoint") || "",
  });

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors };
  }

  const { name, accessKeyId, secretAccessKey, region, bucket, endpoint } =
    validated.data;

  const creds: S3Credentials = {
    accessKeyId,
    secretAccessKey,
    region,
    bucket,
    endpoint: endpoint || undefined,
  };

  const existingCount = await prisma.storageConnection.count();

  await prisma.storageConnection.create({
    data: {
      name,
      provider: "S3_COMPATIBLE",
      accountLabel: `${bucket} / ${region}`,
      isDefault: existingCount === 0,
      encryptedCredentials: encryptSecret(JSON.stringify(creds)),
    },
  });

  revalidatePath("/storage");
  redirect("/storage");
}

const S3_SECRET_PASSCODE = "gotim123";

export type EditableStorageConnection =
  | {
      provider: "S3_COMPATIBLE";
      id: string;
      name: string;
      accessKeyId: string;
      hasSecretKey: boolean;
      region: string;
      bucket: string;
      endpoint: string;
    }
  | {
      provider: "GOOGLE_DRIVE";
      id: string;
      name: string;
      accountLabel: string;
    };

export async function getEditableStorageConnection(
  id: string
): Promise<StorageResult<{ connection: EditableStorageConnection }>> {
  await requirePublisher();
  const conn = await prisma.storageConnection.findUnique({ where: { id } });
  if (!conn) {
    return { ok: false, message: "Storage connection not found." };
  }

  if (conn.provider === "GOOGLE_DRIVE") {
    return {
      ok: true,
      connection: {
        provider: "GOOGLE_DRIVE",
        id: conn.id,
        name: conn.name,
        accountLabel: conn.accountLabel,
      },
    };
  }

  try {
    const creds = JSON.parse(
      decryptSecret(conn.encryptedCredentials)
    ) as S3Credentials;
    return {
      ok: true,
      connection: {
        provider: "S3_COMPATIBLE",
        id: conn.id,
        name: conn.name,
        accessKeyId: creds.accessKeyId ?? "",
        hasSecretKey: Boolean(creds.secretAccessKey),
        region: creds.region ?? "",
        bucket: creds.bucket ?? "",
        endpoint: creds.endpoint ?? "",
      },
    };
  } catch (err) {
    console.error(`Failed to decrypt credentials for connection ${id}`, err);
    return {
      ok: false,
      message: "Could not decrypt saved credentials (check ENCRYPTION_KEY).",
    };
  }
}

export async function revealS3SecretKey(
  id: string,
  passcode: string
): Promise<StorageResult<{ secretAccessKey: string }>> {
  await requirePublisher();

  if (passcode !== S3_SECRET_PASSCODE) {
    return { ok: false, message: "Invalid secret code." };
  }

  const conn = await prisma.storageConnection.findUnique({ where: { id } });
  if (!conn || conn.provider !== "S3_COMPATIBLE") {
    return { ok: false, message: "S3 storage connection not found." };
  }

  try {
    const creds = JSON.parse(
      decryptSecret(conn.encryptedCredentials)
    ) as S3Credentials;
    return { ok: true, secretAccessKey: creds.secretAccessKey ?? "" };
  } catch (err) {
    console.error(`Failed to decrypt secret key for connection ${id}`, err);
    return {
      ok: false,
      message: "Could not decrypt saved credentials (check ENCRYPTION_KEY).",
    };
  }
}

export type UpdateStorageResult =
  | { ok: true }
  | { ok: false; errors?: Record<string, string[]>; message?: string };

export async function updateStorageConnection(
  formData: FormData
): Promise<UpdateStorageResult> {
  await requirePublisher();

  const id = String(formData.get("id") ?? "");
  const existing = await prisma.storageConnection.findUnique({ where: { id } });
  if (!existing) {
    return { ok: false, message: "Storage connection not found." };
  }

  if (existing.provider === "GOOGLE_DRIVE") {
    const name = String(formData.get("name") ?? "").trim();
    if (name.length < 2) {
      return { ok: false, errors: { name: ["Give this connection a name."] } };
    }
    await prisma.storageConnection.update({
      where: { id },
      data: { name },
    });
    revalidatePath("/storage");
    revalidatePath("/apps");
    return { ok: true };
  }

  let existingSecretKey = "";
  try {
    const existingCreds = JSON.parse(
      decryptSecret(existing.encryptedCredentials)
    ) as S3Credentials;
    existingSecretKey = existingCreds.secretAccessKey ?? "";
  } catch {
    // Allow overwriting broken credentials if user supplies a new secret key.
  }

  const submittedSecret = String(formData.get("secretAccessKey") ?? "");
  const effectiveSecret =
    submittedSecret.length > 0 ? submittedSecret : existingSecretKey;

  const validated = S3ConnectionSchema.safeParse({
    name: formData.get("name"),
    accessKeyId: formData.get("accessKeyId"),
    secretAccessKey: effectiveSecret,
    region: formData.get("region"),
    bucket: formData.get("bucket"),
    endpoint: formData.get("endpoint") || "",
  });

  if (!validated.success) {
    return {
      ok: false,
      errors: validated.error.flatten().fieldErrors as Record<string, string[]>,
    };
  }

  const { name, accessKeyId, secretAccessKey, region, bucket, endpoint } =
    validated.data;

  const creds: S3Credentials = {
    accessKeyId,
    secretAccessKey,
    region,
    bucket,
    endpoint: endpoint || undefined,
  };

  await prisma.storageConnection.update({
    where: { id },
    data: {
      name,
      accountLabel: `${bucket} / ${region}`,
      encryptedCredentials: encryptSecret(JSON.stringify(creds)),
    },
  });

  revalidatePath("/storage");
  revalidatePath("/apps");
  return { ok: true };
}

export async function setDefaultConnection(formData: FormData) {
  await requirePublisher();
  const id = String(formData.get("id"));

  await prisma.$transaction([
    prisma.storageConnection.updateMany({
      data: { isDefault: false },
      where: {},
    }),
    prisma.storageConnection.update({
      where: { id },
      data: { isDefault: true },
    }),
  ]);

  revalidatePath("/storage");
}

export async function disconnectConnection(formData: FormData) {
  await requirePublisher();
  const id = String(formData.get("id"));
  await prisma.storageConnection.delete({ where: { id } });
  revalidatePath("/storage");
}

export async function setApplicationStorage(formData: FormData) {
  await requirePublisher();
  const applicationId = String(formData.get("applicationId"));
  const storageConnectionId = String(formData.get("storageConnectionId"));
  await prisma.application.update({
    where: { id: applicationId },
    data: { defaultStorageId: storageConnectionId },
  });
  revalidatePath("/storage");
}

export type { UploadTarget, S3UploadTarget } from "@/lib/buildPublish";

export async function startS3Upload(
  applicationId: string,
  filename: string,
  contentType: string,
  partCount: number
): Promise<S3UploadTarget> {
  await requirePublisher();
  return openS3Upload(applicationId, filename, contentType, partCount);
}

export async function completeS3Upload(
  storageConnectionId: string,
  objectKey: string,
  uploadId: string,
  partCount: number
): Promise<StorageResult> {
  await requirePublisher();
  return asStorageResult(storageConnectionId, async () => {
    await completeS3MultipartUpload(await s3CredsFor(storageConnectionId), objectKey, uploadId, partCount);
    return {};
  });
}

/** Best effort: frees the parts already stored when an upload is given up. */
export async function abortS3Upload(
  storageConnectionId: string,
  objectKey: string,
  uploadId: string
): Promise<StorageResult> {
  await requirePublisher();
  return asStorageResult(storageConnectionId, async () => {
    await abortS3MultipartUpload(await s3CredsFor(storageConnectionId), objectKey, uploadId);
    return {};
  });
}

export async function createGDriveUploadSession(
  applicationId: string,
  filename: string,
  mimeType: string
): Promise<UploadTarget> {
  await requirePublisher();
  return openGDriveUpload(applicationId, filename, mimeType);
}

export type FinalizeBuildResult =
  | { ok: true; appSlug: string; id: string }
  | {
      ok: false;
      errors?: Partial<Record<"version" | "number" | "feature", string[]>>;
      message?: string;
    };

export async function finalizeBuild(formData: FormData): Promise<FinalizeBuildResult> {
  const user = await requirePublisher();

  const rawTickets = formData.get("tickets");
  let parsedTickets: Array<{ repo: string; number: number; title: string; htmlUrl: string }> = [];
  if (rawTickets) {
    try {
      const arr = JSON.parse(String(rawTickets));
      parsedTickets = TicketRefSchema.array().parse(arr);
    } catch {
      return { ok: false, message: "Invalid ticket data." };
    }
  }

  const validated = BuildFormSchema.safeParse({
    applicationId: formData.get("applicationId"),
    version: formData.get("version"),
    number: formData.get("number"),
    feature: formData.get("feature"),
    tickets: parsedTickets,
    releaseNotes: formData.get("releaseNotes") || undefined,
    storageConnectionId: formData.get("storageConnectionId"),
    storageObjectKey: formData.get("storageObjectKey"),
    apkFileName: formData.get("apkFileName"),
    apkSizeBytes: formData.get("apkSizeBytes"),
    hasInspector: formData.get("hasInspector"),
    environment: formData.get("environment"),
  });

  if (!validated.success) {
    return { ok: false, errors: validated.error.flatten().fieldErrors };
  }

  const result = await publishBuild(user, validated.data, parsedTickets);
  if (!result.ok) return result;

  revalidatePath(`/apps/${result.appSlug}`);
  revalidatePath("/");
  return { ok: true, appSlug: result.appSlug, id: result.id };
}

export type ReplaceApkResult =
  | {
      ok: true;
      /** Outcome of the "APK updated" comments on linked issues; null when none were sent. */
      comments: { posted: number; failed: string[]; skipped?: string } | null;
    }
  | { ok: false; message: string };

/** Swaps the APK behind an existing build (see replaceApk in lib/buildPublish.ts). */
export async function replaceBuildApk(formData: FormData): Promise<ReplaceApkResult> {
  const user = await requirePublisher();

  const validated = ReplaceApkSchema.safeParse({
    buildId: formData.get("buildId"),
    note: formData.get("note") || undefined,
    storageConnectionId: formData.get("storageConnectionId"),
    storageObjectKey: formData.get("storageObjectKey"),
    apkFileName: formData.get("apkFileName"),
    apkSizeBytes: formData.get("apkSizeBytes"),
    hasInspector: formData.get("hasInspector"),
  });
  const notifyIssues = formData.get("notifyIssues") === "true";
  if (!validated.success) {
    const first = Object.values(validated.error.flatten().fieldErrors).flat()[0];
    return { ok: false, message: first ?? "Invalid replace request." };
  }

  const result = await replaceApk(user, validated.data, { notifyIssues });
  if (!result.ok) return result;

  revalidatePath(`/apps/${result.appSlug}`);
  revalidatePath(`/apps/${result.appSlug}/builds/${validated.data.buildId}`);
  if (result.shareToken) revalidatePath(`/share/${result.shareToken}`);
  revalidatePath("/storage");
  return { ok: true, comments: result.comments };
}

export type AddTicketsResult =
  | { ok: true; added: number; posted: number; failed: string[] }
  | { ok: false; message: string };

/**
 * Links more GitHub issues to an existing build and posts the usual build
 * comment on each newly linked one. Only the build's developer may do this.
 */
export async function addBuildTickets(
  buildId: string,
  tickets: Array<{ repo: string; number: number; title: string; htmlUrl: string }>
): Promise<AddTicketsResult> {
  const user = await requirePublisher();

  const parsed = TicketRefSchema.array().min(1).safeParse(tickets);
  if (!parsed.success) return { ok: false, message: "Pick at least one issue." };

  const build = await prisma.build.findUnique({
    where: { id: buildId },
    include: {
      application: { select: { slug: true, name: true } },
      tickets: { select: { repo: true, number: true } },
    },
  });
  if (!build) return { ok: false, message: "Build not found." };
  if (build.developerId !== user.id) {
    return { ok: false, message: "Only the developer who uploaded this build can link issues to it." };
  }

  const linked = new Set(build.tickets.map((t) => `${t.repo}#${t.number}`));
  const fresh = parsed.data.filter((t) => !linked.has(`${t.repo}#${t.number}`));
  if (fresh.length === 0) return { ok: false, message: "Those issues are already linked." };

  const githubToken = await getGithubToken(user.id);
  if (!githubToken) return { ok: false, message: NO_GITHUB_TOKEN_MESSAGE };

  // The comment links the public share page. Builds published without issues
  // may not have one yet.
  let shareToken = build.shareToken;
  if (!shareToken) {
    shareToken = randomBytes(18).toString("base64url");
    await prisma.build.update({ where: { id: build.id }, data: { shareToken } });
  }
  const shareUrl = absoluteUrl(`/share/${shareToken}`);

  await prisma.buildTicket.createMany({
    data: fresh.map((t) => ({
      buildId: build.id,
      repo: t.repo,
      number: t.number,
      title: t.title,
      htmlUrl: t.htmlUrl,
    })),
    skipDuplicates: true,
  });

  // Awaited and settled here: the comment-status poller times PENDING tickets
  // out against the build's createdAt, which on an old build is long past.
  const commentArgs = {
    token: githubToken,
    appName: build.application.name,
    shareUrl,
    buildNumber: build.number,
    version: build.version,
    feature: build.feature,
    developerName: user.name,
    apkSizeBytes: Number(build.apkSizeBytes ?? 0),
  };
  const results = await Promise.allSettled(
    fresh.map((t) => postBuildComment({ repo: t.repo, issueNumber: t.number, ...commentArgs }))
  );
  await Promise.all(
    fresh.map((t, i) => {
      const r = results[i];
      return prisma.buildTicket.update({
        where: { buildId_repo_number: { buildId: build.id, repo: t.repo, number: t.number } },
        data:
          r.status === "fulfilled"
            ? { commentStatus: "POSTED", commentError: null }
            : {
                commentStatus: "FAILED",
                commentError: r.reason instanceof Error ? r.reason.message : "Unknown error",
              },
      });
    })
  );

  revalidatePath(`/apps/${build.application.slug}`);
  revalidatePath(`/apps/${build.application.slug}/builds/${build.id}`);
  revalidatePath(`/share/${shareToken}`);
  return {
    ok: true,
    added: fresh.length,
    posted: results.filter((r) => r.status === "fulfilled").length,
    failed: fresh.filter((_, i) => results[i].status === "rejected").map((t) => `${t.repo}#${t.number}`),
  };
}

export type UnlinkedFile = {
  key: string;
  name: string;
  size: number;
  createdAt: string | null;
  /** Trashed on Drive (recoverable) vs. permanently deleted (S3 has no trash). */
  recoverable: boolean;
};

/** Lists files sitting in a connection's storage that no Build references —
 *  leftovers from uploads that failed, or were abandoned, after the file
 *  landed in storage but before the build record was created. */
export type StorageResult<T = object> = ({ ok: true } & T) | { ok: false; message: string };

/** Returned rather than thrown, so the real reason reaches the UI in production. */
async function asStorageResult<T extends object>(
  storageConnectionId: string,
  run: () => Promise<T>
): Promise<StorageResult<T>> {
  try {
    return { ok: true, ...(await run()) };
  } catch (err) {
    console.error(`storage action failed for connection ${storageConnectionId}`, err);
    const connection = await prisma.storageConnection.findUnique({
      where: { id: storageConnectionId },
      select: { accountLabel: true },
    });
    return { ok: false, message: storageErrorMessage(err, connection) };
  }
}

export async function findUnlinkedFiles(
  storageConnectionId: string
): Promise<StorageResult<{ files: UnlinkedFile[] }>> {
  await requirePublisher();
  return asStorageResult(storageConnectionId, async () => ({
    files: await scanUnlinkedFiles(storageConnectionId),
  }));
}

export async function deleteUnlinkedFile(
  storageConnectionId: string,
  fileKey: string
): Promise<StorageResult> {
  await requirePublisher();
  return asStorageResult(storageConnectionId, async () => {
    await removeUnlinkedFile(storageConnectionId, fileKey);
    return {};
  });
}

async function scanUnlinkedFiles(storageConnectionId: string): Promise<UnlinkedFile[]> {
  const connection = await prisma.storageConnection.findUnique({
    where: { id: storageConnectionId },
  });
  if (!connection) throw new Error("Storage connection not found");

  const linkedKeys = new Set(
    (
      await prisma.build.findMany({
        where: { storageConnectionId },
        select: { storageObjectKey: true },
      })
    )
      .map((b) => b.storageObjectKey)
      .filter((k): k is string => !!k)
  );

  if (connection.provider === "GOOGLE_DRIVE") {
    const { refreshToken } = JSON.parse(
      decryptSecret(connection.encryptedCredentials)
    ) as { refreshToken: string };
    const files = await listDistributionFolderFiles(refreshToken);
    return files
      .filter((f) => !linkedKeys.has(f.id))
      .map((f) => ({
        key: f.id,
        name: f.name,
        size: f.size,
        createdAt: f.createdTime,
        recoverable: true,
      }));
  }

  const creds = JSON.parse(
    decryptSecret(connection.encryptedCredentials)
  ) as S3Credentials;
  const objects = await listS3Objects(creds);
  return objects
    .filter((o) => !linkedKeys.has(o.key))
    .map((o) => ({
      key: o.key,
      name: o.key,
      size: o.size,
      createdAt: o.lastModified ? o.lastModified.toISOString() : null,
      recoverable: false,
    }));
}

async function removeUnlinkedFile(storageConnectionId: string, fileKey: string) {
  const connection = await prisma.storageConnection.findUnique({
    where: { id: storageConnectionId },
  });
  if (!connection) throw new Error("Storage connection not found");

  // Re-check right before deleting — a build may have been published with
  // this exact key in the moments since the list was fetched.
  const stillLinked = await prisma.build.findFirst({
    where: { storageConnectionId, storageObjectKey: fileKey },
  });
  if (stillLinked) {
    throw new Error("This file is linked to a build — refusing to delete it.");
  }

  await removeStoredObject(connection, fileKey);

  revalidatePath("/storage");
}
