import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BackupView } from "@/lib/ai/provider-options";

import { listBackupAiModels, saveBackupAiProvider, saveBackupApiKey, testBackupAiConnection } from "./actions";
import { BackupProviderSection } from "./backup-provider-section";

vi.mock("./actions", () => ({
  saveBackupAiProvider: vi.fn(),
  saveBackupApiKey: vi.fn(),
  listBackupAiModels: vi.fn(),
  testBackupAiConnection: vi.fn(),
}));
vi.mock("@/components/toast", () => ({ toast: vi.fn(), toastResult: (result: unknown) => result }));

const none: BackupView = { provider: null, baseUrl: "", model: "", keyState: "none", keyEnding: null };
const calm = { failures: 0, until: null, reason: null };
const groq = { provider: "GROQ" as const, model: "openai/gpt-oss-120b" };

beforeEach(() => {
  vi.mocked(saveBackupAiProvider).mockReset().mockResolvedValue({ ok: true, data: { keyState: "none", keyEnding: null } });
  vi.mocked(saveBackupApiKey).mockReset().mockResolvedValue({ ok: true, data: { keyState: "set", keyEnding: "9xyz" } });
  vi.mocked(listBackupAiModels).mockReset().mockResolvedValue({ ok: true, data: { models: ["claude-sonnet-5-5", "claude-haiku-5-5"], problem: null } });
  vi.mocked(testBackupAiConnection).mockReset().mockResolvedValue({ ok: true, data: { connected: true, model: "claude-sonnet-5-5", seconds: 2.1 } });
});

describe("BackupProviderSection (jobauto fork)", () => {
  it("starts with no backup and only the choice", () => {
    render(<BackupProviderSection initial={none} fallback={calm} primary={groq} />);
    expect(screen.getByRole("heading", { name: "Backup provider" })).toBeInTheDocument();
    expect(screen.getByLabelText("Backup provider")).toHaveValue("");
    expect(screen.queryByLabelText("Backup model")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Test backup" })).not.toBeInTheDocument();
    expect(listBackupAiModels).not.toHaveBeenCalled();
  });

  it("saves a chosen provider with its own address and model, then lists its models", async () => {
    render(<BackupProviderSection initial={none} fallback={calm} primary={groq} />);
    await userEvent.selectOptions(screen.getByLabelText("Backup provider"), "ANTHROPIC");
    expect(saveBackupAiProvider).toHaveBeenCalledWith({ provider: "ANTHROPIC", baseUrl: "https://api.anthropic.com", model: "claude-opus-5-5" });
    await waitFor(() => expect(listBackupAiModels).toHaveBeenCalled());
    expect(screen.getByLabelText("Backup server address")).toHaveValue("https://api.anthropic.com");
    expect(await screen.findByRole("option", { name: "claude-haiku-5-5" })).toBeInTheDocument();
  });

  it("saves the backup's key and never shows it", async () => {
    render(<BackupProviderSection initial={{ ...none, provider: "ANTHROPIC", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5" }} fallback={calm} primary={groq} />);
    await userEvent.type(screen.getByLabelText("Backup API key"), "sk-ant-secret{Enter}");
    expect(saveBackupApiKey).toHaveBeenCalledWith({ change: { action: "set", value: "sk-ant-secret" } });
    expect(await screen.findByText("9xyz")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("sk-ant-secret")).not.toBeInTheDocument();
  });

  it("removes the backup with None", async () => {
    render(<BackupProviderSection initial={{ ...none, provider: "ANTHROPIC", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5", keyState: "set", keyEnding: "9xyz" }} fallback={calm} primary={groq} />);
    await userEvent.selectOptions(screen.getByLabelText("Backup provider"), "");
    expect(saveBackupAiProvider).toHaveBeenLastCalledWith({ provider: null, baseUrl: "", model: "" });
    expect(screen.queryByLabelText("Backup model")).not.toBeInTheDocument();
  });

  it("tests the backup", async () => {
    render(<BackupProviderSection initial={{ ...none, provider: "ANTHROPIC", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5", keyState: "set", keyEnding: "9xyz" }} fallback={calm} primary={groq} />);
    await userEvent.click(screen.getByRole("button", { name: "Test backup" }));
    expect(await screen.findByText("Connected. claude-sonnet-5-5 answered in 2.1 s")).toBeInTheDocument();
  });

  it("warns when the backup is the provider and model above", () => {
    render(<BackupProviderSection initial={{ ...none, provider: "GROQ", baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b" }} fallback={calm} primary={groq} />);
    expect(screen.getByText(/That's the provider and model above/)).toBeInTheDocument();
  });

  it("says when the backup is answering everything, and why", () => {
    const until = new Date(2026, 11, 9, 14, 32).toISOString();
    render(
      <BackupProviderSection
        initial={{ ...none, provider: "ANTHROPIC", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5", keyState: "set", keyEnding: "9xyz" }}
        fallback={{ failures: 1, until, reason: "The AI provider is limiting requests right now. Wait a minute and try again." }}
        primary={groq}
      />,
    );
    expect(screen.getByText(/The backup is answering everything until 14:32, because the provider above failed: The AI provider is limiting requests/)).toBeInTheDocument();
  });
});
