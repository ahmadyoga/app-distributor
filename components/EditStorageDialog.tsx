"use client";

import { useState } from "react";
import {
  getEditableStorageConnection,
  revealS3SecretKey,
  updateStorageConnection,
  type EditableStorageConnection,
} from "@/app/actions/storage";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import styles from "@/app/(app)/storage/storage.module.css";

export function EditStorageDialog({
  storageConnectionId,
  connectionName,
}: {
  storageConnectionId: string;
  connectionName: string;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [data, setData] = useState<EditableStorageConnection | null>(null);
  const [secretValue, setSecretValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [askingPasscode, setAskingPasscode] = useState(false);
  const [passcode, setPasscode] = useState("");
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  function resetSecretState() {
    setSecretValue("");
    setRevealed(false);
    setShowSecret(false);
    setAskingPasscode(false);
    setPasscode("");
    setRevealing(false);
    setRevealError(null);
  }

  async function openAndLoad() {
    setOpen(true);
    setLoading(true);
    setError(null);
    setFieldErrors({});
    resetSecretState();
    try {
      const res = await getEditableStorageConnection(storageConnectionId);
      if (res.ok) {
        setData(res.connection);
      } else {
        setError(res.message);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load storage settings."
      );
    } finally {
      setLoading(false);
    }
  }

  function close() {
    setOpen(false);
    setData(null);
    setError(null);
    setFieldErrors({});
    resetSecretState();
  }

  async function handleUnlockSecret() {
    if (!passcode || revealing) return;
    setRevealing(true);
    setRevealError(null);
    try {
      const res = await revealS3SecretKey(storageConnectionId, passcode);
      if (res.ok) {
        setSecretValue(res.secretAccessKey);
        setRevealed(true);
        setShowSecret(true);
        setAskingPasscode(false);
        setPasscode("");
      } else {
        setRevealError(res.message);
      }
    } catch (err) {
      setRevealError(
        err instanceof Error ? err.message : "Failed to verify secret code."
      );
    } finally {
      setRevealing(false);
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setFieldErrors({});
    try {
      const formData = new FormData(e.currentTarget);
      const res = await updateStorageConnection(formData);
      if (res.ok) {
        close();
      } else {
        if (res.errors) setFieldErrors(res.errors);
        if (res.message) setError(res.message);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to update storage."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Button type="button" variant="ghost" size="sm" onClick={openAndLoad}>
        Edit
      </Button>

      {open && (
        <div className={styles.scrim} onClick={close}>
          <div className={styles.dialog} onClick={(e) => e.stopPropagation()}>
            <h2 className={styles.dialogTitle}>
              Edit storage — {connectionName}
            </h2>
            <p className={styles.dialogSub}>
              {data?.provider === "GOOGLE_DRIVE"
                ? "Rename this Google Drive connection or reconnect the account."
                : "Inspect or update the credentials, bucket and endpoint for this storage."}
            </p>

            {loading && (
              <p style={{ fontSize: 13, color: "var(--muted)", marginBottom: 16 }}>
                Loading configuration…
              </p>
            )}

            {error && (
              <p style={{ fontSize: 13, color: "var(--danger)", marginBottom: 12 }}>
                {error}
              </p>
            )}

            {!loading && data?.provider === "S3_COMPATIBLE" && (
              <form onSubmit={handleSubmit}>
                <input type="hidden" name="id" value={data.id} />
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                    marginBottom: 16,
                  }}
                >
                  <Field label="Connection name">
                    <Input
                      name="name"
                      defaultValue={data.name}
                      placeholder="Build Storage"
                      required
                    />
                    {fieldErrors.name && (
                      <span style={{ fontSize: 12, color: "var(--danger)" }}>
                        {fieldErrors.name[0]}
                      </span>
                    )}
                  </Field>

                  <Field label="Access key ID">
                    <Input
                      name="accessKeyId"
                      defaultValue={data.accessKeyId}
                      autoComplete="off"
                      mono
                      required
                    />
                    {fieldErrors.accessKeyId && (
                      <span style={{ fontSize: 12, color: "var(--danger)" }}>
                        {fieldErrors.accessKeyId[0]}
                      </span>
                    )}
                  </Field>

                  <Field
                    label="Secret access key"
                    hint={
                      revealed
                        ? undefined
                        : "Leave blank to keep the existing secret key, or enter the secret code to view it."
                    }
                  >
                    <div style={{ display: "flex", gap: 6 }}>
                      <Input
                        name="secretAccessKey"
                        type={showSecret ? "text" : "password"}
                        value={secretValue}
                        onChange={(e) => setSecretValue(e.target.value)}
                        placeholder={
                          data.hasSecretKey && !revealed
                            ? "•••••••••••• (saved)"
                            : ""
                        }
                        autoComplete="new-password"
                        style={{ flex: 1 }}
                        mono
                        required={!data.hasSecretKey}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="md"
                        onClick={(e) => {
                          e.preventDefault();
                          if (revealed) {
                            setShowSecret((v) => !v);
                          } else {
                            setAskingPasscode((v) => !v);
                            setRevealError(null);
                          }
                        }}
                      >
                        {revealed
                          ? showSecret
                            ? "Hide"
                            : "Show"
                          : askingPasscode
                            ? "Cancel"
                            : "Show"}
                      </Button>
                    </div>
                    {fieldErrors.secretAccessKey && (
                      <span style={{ fontSize: 12, color: "var(--danger)" }}>
                        {fieldErrors.secretAccessKey[0]}
                      </span>
                    )}
                  </Field>

                  {askingPasscode && !revealed && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        marginTop: -4,
                        padding: 10,
                        border: "var(--bw) solid var(--line)",
                        borderRadius: "var(--r-sm)",
                      }}
                    >
                      <span style={{ fontSize: 11, color: "var(--muted)" }}>
                        Enter secret code to view S3 secret key:
                      </span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <Input
                          type="password"
                          value={passcode}
                          onChange={(e) => setPasscode(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleUnlockSecret();
                            }
                          }}
                          placeholder="Secret code"
                          autoComplete="off"
                          style={{ flex: 1 }}
                          mono
                          autoFocus
                        />
                        <Button
                          type="button"
                          variant="primary"
                          size="md"
                          disabled={revealing || !passcode}
                          onClick={() => void handleUnlockSecret()}
                        >
                          {revealing ? "Checking…" : "Unlock"}
                        </Button>
                      </div>
                      {revealError && (
                        <span style={{ fontSize: 12, color: "var(--danger)" }}>
                          {revealError}
                        </span>
                      )}
                    </div>
                  )}

                  <Field label="Region">
                    <Input
                      name="region"
                      defaultValue={data.region}
                      placeholder="eu-central-1"
                      mono
                      required
                    />
                    {fieldErrors.region && (
                      <span style={{ fontSize: 12, color: "var(--danger)" }}>
                        {fieldErrors.region[0]}
                      </span>
                    )}
                  </Field>

                  <Field label="Bucket">
                    <Input
                      name="bucket"
                      defaultValue={data.bucket}
                      mono
                      required
                    />
                    {fieldErrors.bucket && (
                      <span style={{ fontSize: 12, color: "var(--danger)" }}>
                        {fieldErrors.bucket[0]}
                      </span>
                    )}
                  </Field>

                  <Field
                    label={
                      <>
                        Endpoint{" "}
                        <span style={{ fontWeight: 400, color: "var(--muted)" }}>
                          optional — for R2/MinIO/etc
                        </span>
                      </>
                    }
                  >
                    <Input
                      name="endpoint"
                      defaultValue={data.endpoint}
                      placeholder="https://…"
                      mono
                    />
                    {fieldErrors.endpoint && (
                      <span style={{ fontSize: 12, color: "var(--danger)" }}>
                        {fieldErrors.endpoint[0]}
                      </span>
                    )}
                  </Field>
                </div>

                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <Button type="button" variant="ghost" size="md" onClick={close}>
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    disabled={saving}
                  >
                    {saving ? "Saving…" : "Save changes"}
                  </Button>
                </div>
              </form>
            )}

            {!loading && data?.provider === "GOOGLE_DRIVE" && (
              <form onSubmit={handleSubmit}>
                <input type="hidden" name="id" value={data.id} />
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                    marginBottom: 16,
                  }}
                >
                  <Field label="Connection name">
                    <Input
                      name="name"
                      defaultValue={data.name}
                      placeholder="Google Drive"
                      required
                    />
                    {fieldErrors.name && (
                      <span style={{ fontSize: 12, color: "var(--danger)" }}>
                        {fieldErrors.name[0]}
                      </span>
                    )}
                  </Field>

                  <Field
                    label="Connected Google account"
                    hint="Managed via Google OAuth — use Reconnect below if token expired."
                  >
                    <Input value={data.accountLabel} mono disabled />
                  </Field>
                </div>

                <div
                  style={{
                    display: "flex",
                    gap: 8,
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <a
                    href="/api/storage/gdrive/oauth/start"
                    style={{ fontSize: 12, color: "var(--muted)", textDecoration: "underline" }}
                  >
                    Reconnect Google account
                  </a>
                  <div style={{ display: "flex", gap: 8 }}>
                    <Button type="button" variant="ghost" size="md" onClick={close}>
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      variant="primary"
                      size="md"
                      disabled={saving}
                    >
                      {saving ? "Saving…" : "Save changes"}
                    </Button>
                  </div>
                </div>
              </form>
            )}

            {!loading && !data && (
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <Button type="button" variant="ghost" size="md" onClick={close}>
                  Close
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
