import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import * as z from "zod";
import { prisma } from "@/lib/db";
import { requireApiPublisher } from "@/lib/apiAuth";
import { replaceApk } from "@/lib/buildPublish";
import { absoluteUrl } from "@/lib/url";
import { ReplaceApkSchema } from "@/app/lib/definitions";

const ReplaceSchema = z.object({
  app: z.string().min(1),
  number: z.string().min(1),
  note: z.string().optional(),
  /** Comment "APK updated" on the build's linked issues. */
  notifyIssues: z.boolean().optional(),
  hasInspector: z.boolean().optional(),
  storageConnectionId: z.string(),
  storageObjectKey: z.string(),
  apkFileName: z.string(),
  apkSizeBytes: z.number().int().positive(),
});

/**
 * Replaces the APK of an existing build (app slug + build number) with one the
 * CLI already put in storage. Same as the web's "Replace APK": links stay valid.
 */
export async function POST(req: Request) {
  const auth = await requireApiPublisher(req);
  if ("error" in auth) return auth.error;
  const { user } = auth;

  const parsed = ReplaceSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request.", fields: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }
  const body = parsed.data;

  const build = await prisma.build.findFirst({
    where: { application: { slug: body.app }, number: body.number },
    select: { id: true },
  });
  if (!build) {
    return NextResponse.json({ error: `Build ${body.number} of "${body.app}" not found.` }, { status: 404 });
  }

  const validated = ReplaceApkSchema.safeParse({
    buildId: build.id,
    note: body.note || undefined,
    storageConnectionId: body.storageConnectionId,
    storageObjectKey: body.storageObjectKey,
    apkFileName: body.apkFileName,
    apkSizeBytes: body.apkSizeBytes,
    hasInspector: String(body.hasInspector ?? false),
  });
  if (!validated.success) {
    return NextResponse.json(
      { error: "Invalid replace request.", fields: validated.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const result = await replaceApk(user, validated.data, { notifyIssues: body.notifyIssues });
  if (!result.ok) {
    const status = result.message.startsWith("Only the developer") ? 403 : 400;
    return NextResponse.json({ error: result.message }, { status });
  }

  revalidatePath(`/apps/${result.appSlug}`);
  revalidatePath(`/apps/${result.appSlug}/builds/${build.id}`);
  if (result.shareToken) revalidatePath(`/share/${result.shareToken}`);
  revalidatePath("/storage");
  return NextResponse.json({
    id: build.id,
    url: absoluteUrl(`/apps/${result.appSlug}/builds/${build.id}`),
    shareUrl: result.shareToken ? absoluteUrl(`/share/${result.shareToken}`) : null,
    comments: result.comments,
  });
}
