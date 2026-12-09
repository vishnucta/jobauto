"use client";

import { useEffect, useState } from "react";

import { useTrackSave } from "@/components/save-tracker";
import { toast, toastResult } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Toggle } from "@/components/ui/toggle";
import type { AiProvider } from "@/generated/prisma/enums";
import { API_KEY_UNREADABLE, PROVIDER_OPTIONS, providerOption, type BackupView, type FallbackStatus } from "@/lib/ai/provider-options";
import { cn } from "@/lib/cn";

import { listBackupAiModels, saveBackupAiProvider, saveBackupApiKey, setBackupEnabled, testBackupAiConnection } from "./actions";

const NONE = "";
const OTHER_MODEL = "__other";

const toModels = (result: Awaited<ReturnType<typeof listBackupAiModels>>) =>
  result.ok ? { loading: false, list: result.data.models, problem: result.data.problem } : { loading: false, list: [], problem: result.error };

type Test = { status: "untested" } | { status: "testing" } | { status: "connected"; model: string; seconds: number } | { status: "failed"; message: string };

/** "14:32": when the backup stops answering everything. */
const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/**
 * Settings → AI provider → Backup provider (jobauto fork, ai/fallback.ts).
 * Any provider, with its own address, model and key, answers when the one
 * above fails for a reason it can fix: a rate limit, an outage, a timeout,
 * or a request too long. Each field saves as it changes, as above.
 */
export function BackupProviderSection({ initial, fallback, primary }: { initial: BackupView; fallback: FallbackStatus; primary: { provider: AiProvider; model: string } }) {
  const track = useTrackSave();
  const [provider, setProvider] = useState<AiProvider | null>(initial.provider);
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl);
  const [model, setModel] = useState(initial.model);
  const [keyState, setKeyState] = useState(initial.keyState);
  const [keyEnding, setKeyEnding] = useState(initial.keyEnding);
  const [replacingKey, setReplacingKey] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const [otherModel, setOtherModel] = useState(false);
  const [models, setModels] = useState<{ loading: boolean; list: string[]; problem: string | null }>({ loading: Boolean(initial.provider), list: [], problem: null });
  const [test, setTest] = useState<Test>({ status: "untested" });
  const [enabled, setEnabled] = useState(initial.enabled);
  const option = provider ? providerOption(provider) : null;

  const switchBackup = async (next: boolean) => {
    setEnabled(next);
    const result = toastResult(await track(setBackupEnabled({ enabled: next })));
    if (!result.ok) setEnabled(!next);
  };

  const reloadModels = () => {
    setModels((current) => ({ ...current, loading: true }));
    void listBackupAiModels({}).then((result) => setModels(toModels(result)));
  };

  // The list for what's saved when the page opens.
  useEffect(() => {
    if (!initial.provider) return;
    let current = true;
    void listBackupAiModels({}).then((result) => {
      if (current) setModels(toModels(result));
    });
    return () => {
      current = false;
    };
  }, [initial.provider]);

  const save = async (next: { provider: AiProvider | null; baseUrl: string; model: string }, serverChanged: boolean) => {
    setTest({ status: "untested" });
    const result = toastResult(await track(saveBackupAiProvider(next)));
    if (!result.ok) return;
    setKeyState(result.data.keyState);
    setKeyEnding(result.data.keyEnding);
    if (result.data.keyRemoved) toast("The backup's saved key was for another server, so it's removed. Enter the key for this one.");
    if (serverChanged && next.provider) reloadModels();
  };

  const chooseProvider = (value: string) => {
    const next = value === NONE ? null : (value as AiProvider);
    const nextOption = next ? providerOption(next) : null;
    setProvider(next);
    setBaseUrl(nextOption?.defaultUrl ?? "");
    setModel(nextOption?.defaultModel ?? "");
    setOtherModel(false);
    setKeyInput("");
    setReplacingKey(false);
    setModels({ loading: Boolean(next), list: [], problem: null });
    void save({ provider: next, baseUrl: nextOption?.defaultUrl ?? "", model: nextOption?.defaultModel ?? "" }, true);
  };

  const saveKey = async (change: { action: "set"; value: string } | { action: "clear" }) => {
    const result = toastResult(await track(saveBackupApiKey({ change })));
    if (!result.ok) return;
    setKeyState(result.data.keyState);
    setKeyEnding(result.data.keyEnding);
    setKeyInput("");
    setReplacingKey(false);
    setTest({ status: "untested" });
    reloadModels();
  };

  const runTest = async () => {
    if (test.status === "testing") return;
    if (keyInput.trim()) await saveKey({ action: "set", value: keyInput });
    setTest({ status: "testing" });
    const result = await testBackupAiConnection({});
    if (!result.ok) setTest({ status: "failed", message: result.error });
    else if (result.data.connected) setTest({ status: "connected", model: result.data.model, seconds: result.data.seconds });
    else setTest({ status: "failed", message: result.data.message });
  };

  const sameAsPrimary = provider === primary.provider && model === primary.model;
  const modelChoices = [...new Set([...models.list, model].filter(Boolean))];

  return (
    <Card className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h3 className="text-[15px] font-medium">Backup provider</h3>
        <p className="text-label text-pretty text-muted">
          Answers when the provider above fails for a reason another one can fix. A rate limit, an outage or a broken answer is first retried 3 times,
          10 seconds apart; if it still fails, the backup answers, and keeps answering everything for 90 seconds, then the provider above goes first
          again. Out of credit, a timeout or a request too long for it go to the backup at once. A wrong key or model is never handed on.
        </p>
      </div>

      {provider && (
        <Toggle
          className="border-y border-line py-4"
          label="Use the backup"
          description={
            enabled
              ? "On: the backup answers when the provider above fails."
              : "Off: the provider above answers alone, and a failure shows as an error. The backup's provider, model and key stay saved for when you switch it back on."
          }
          checked={enabled}
          onCheckedChange={(next) => void switchBackup(next)}
        />
      )}

      {provider && enabled && fallback.until && (
        <p role="status" className="rounded-control border border-warning-line bg-warning-surface px-4 py-3 text-control text-pretty text-warning">
          The backup is answering everything until {clock(fallback.until)}
          {fallback.reason ? `, because the provider above failed: ${fallback.reason}` : "."}
        </p>
      )}

      <div className="grid grid-cols-1 gap-x-[18px] gap-y-5 sm:grid-cols-2">
        <Select label="Backup provider" value={provider ?? NONE} onChange={(event) => chooseProvider(event.target.value)}>
          <option value={NONE}>None</option>
          {PROVIDER_OPTIONS.map((entry) => (
            <option key={entry.value} value={entry.value}>
              {entry.name}
            </option>
          ))}
        </Select>

        {provider && option && (
          <>
            <div className="flex flex-col gap-2.5">
              <Select
                label="Backup model"
                value={otherModel ? OTHER_MODEL : model}
                onChange={(event) => {
                  if (event.target.value === OTHER_MODEL) {
                    setOtherModel(true);
                    return;
                  }
                  setOtherModel(false);
                  setModel(event.target.value);
                  void save({ provider, baseUrl, model: event.target.value }, false);
                }}
                error={sameAsPrimary ? "That's the provider and model above: choose another, or the backup can't help." : undefined}
                hint={!sameAsPrimary && !models.loading && models.problem ? `Couldn't list the models: ${models.problem}` : undefined}
              >
                {!model && !otherModel && <option value="">{models.loading ? "Loading models…" : "Choose a model"}</option>}
                {modelChoices.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
                <option value={OTHER_MODEL}>Other model…</option>
              </Select>
              {otherModel && (
                <Input
                  label="Backup model name"
                  value={model}
                  spellCheck={false}
                  autoFocus
                  onChange={(event) => setModel(event.target.value)}
                  onBlur={() => void save({ provider, baseUrl, model }, false)}
                />
              )}
            </div>

            <Input
              className="sm:col-span-2"
              label="Backup server address"
              inputClassName="font-mono text-[13.5px]"
              value={baseUrl}
              placeholder={option.urlPlaceholder}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setBaseUrl(event.target.value);
                setTest({ status: "untested" });
              }}
              onBlur={() => {
                void save({ provider, baseUrl, model }, true);
              }}
            />

            {option.apiKey ? (
              (keyState === "set" || keyState === "env") && !replacingKey ? (
                <div role="group" aria-labelledby="backup-key-label" className="flex flex-col gap-[7px]">
                  <span id="backup-key-label" className="text-label font-medium">
                    Backup {option.apiKey.label}
                  </span>
                  <div className="flex items-center gap-2 rounded-control border border-line-input bg-input py-1 pr-1 pl-3">
                    <span className="min-w-0 flex-1 truncate font-mono text-[13.5px]">
                      {keyEnding ? (
                        <>
                          <span aria-hidden="true">••••••••</span>
                          <span className="sr-only">Saved, ending in </span>
                          {keyEnding}
                        </>
                      ) : (
                        "Saved"
                      )}
                    </span>
                    <Button variant="text" size="sm" onClick={() => setReplacingKey(true)}>
                      Replace
                    </Button>
                  </div>
                  <Button variant="text" size="sm" className="self-start" onClick={() => void saveKey({ action: "clear" })}>
                    Remove saved key
                  </Button>
                </div>
              ) : (
                <Input
                  label={`Backup ${option.apiKey.label}`}
                  hint={keyState === "unreadable" ? undefined : option.apiKey.hint}
                  type="password"
                  autoComplete="off"
                  autoFocus={replacingKey}
                  value={keyInput}
                  placeholder={replacingKey ? "Type the new key" : "Stored encrypted on your server"}
                  error={keyState === "unreadable" ? API_KEY_UNREADABLE : undefined}
                  onChange={(event) => setKeyInput(event.target.value)}
                  onBlur={() => {
                    if (keyInput.trim()) void saveKey({ action: "set", value: keyInput });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && keyInput.trim()) {
                      event.preventDefault();
                      void saveKey({ action: "set", value: keyInput });
                    }
                    if (event.key === "Escape" && replacingKey) {
                      setKeyInput("");
                      setReplacingKey(false);
                    }
                  }}
                />
              )
            ) : (
              <div className="flex flex-col gap-[7px]">
                <span className="text-label text-muted">Backup API key</span>
                <p className="py-[11px] text-sm text-muted">Not needed for a local model</p>
              </div>
            )}
          </>
        )}
      </div>

      {provider && (
        <div
          className={cn(
            "flex flex-wrap items-center gap-x-4 gap-y-2",
            test.status === "connected" && "rounded-control border border-success/30 bg-success/8 px-4 py-3 text-success",
            test.status === "failed" && "rounded-control border border-error/30 bg-error/8 px-4 py-3 text-error",
          )}
        >
          <Button variant={test.status === "connected" || test.status === "failed" ? "text" : "secondary"} size={test.status === "connected" || test.status === "failed" ? "sm" : undefined} onClick={() => void runTest()} disabled={test.status === "testing"}>
            {test.status === "testing" ? "Testing…" : test.status === "untested" ? "Test backup" : "Test again"}
          </Button>
          <p role="status" className="min-w-0 flex-[1_1_280px] text-control text-pretty">
            {test.status === "untested" && <span className="text-muted">The backup is only asked when the provider above fails.</span>}
            {test.status === "testing" && <span className="text-muted">Sending a short test prompt…</span>}
            {test.status === "connected" && `Connected. ${test.model} answered in ${test.seconds.toLocaleString("en-US")} s`}
            {test.status === "failed" && test.message}
          </p>
        </div>
      )}
    </Card>
  );
}
