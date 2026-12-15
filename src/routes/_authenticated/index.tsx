import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { createBatch, deleteBatch } from "@/lib/batches.functions";
import { getMyQuota } from "@/lib/quotas.functions";
import {
  getUserPrompts,
  saveUserPrompt,
  deleteUserPrompt,
  updateUserPrompt,
} from "@/lib/prompts.functions";
import { parseQuestions } from "@/lib/parse-questions";
import { parseSubjective } from "@/lib/batch-options";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { formatDistanceToNow } from "date-fns";

export const Route = createFileRoute("/_authenticated/")({
  component: Dashboard,
  errorComponent: DashboardError,
  notFoundComponent: () => (
    <div className="max-w-md mx-auto text-center py-16 space-y-4">
      <h2 className="text-lg font-semibold">Not found</h2>
      <Link to="/">
        <Button>Back to dashboard</Button>
      </Link>
    </div>
  ),
});

function DashboardError({ error, reset }: { error: Error; reset: () => void }) {
  const router = useRouter();
  return (
    <div className="max-w-md mx-auto text-center py-16 space-y-4">
      <h2 className="text-lg font-semibold">Dashboard failed to load</h2>
      <p className="text-sm text-muted-foreground">{error.message}</p>
      <Button
        onClick={() => {
          router.invalidate();
          reset();
        }}
      >
        Try again
      </Button>
    </div>
  );
}

function Dashboard() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { userId } = Route.useRouteContext();
  const [title, setTitle] = useState("");
  const [rawText, setRawText] = useState("");
  const [subjectType, setSubjectType] = useState<"gk_english" | "math" | "subjective" | "pdf">(
    "gk_english",
  );
  const [solutionLength, setSolutionLength] = useState<"normal" | "long">("normal");
  const [optionCount, setOptionCount] = useState<4 | 5>(4);
  const isPdf = subjectType === "pdf";
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfProgress, setPdfProgress] = useState({ done: 0, total: 0 });
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [pdfPhase, setPdfPhase] = useState<"read" | "prompt">("read");

  // Saved custom prompts for PDF to MCQ (same store as the /pdf page).
  type SavedPrompt = { id: string; name: string; text: string };
  const { data: prompts = [] } = useQuery({
    queryKey: ["prompts", userId],
    queryFn: () => getUserPrompts({ data: {} }) as Promise<SavedPrompt[]>,
    enabled: isPdf,
    staleTime: 60_000,
  });
  const [selectedPromptId, setSelectedPromptId] = useState<string>("default");
  const [promptEditor, setPromptEditor] = useState<
    null | { mode: "new" } | { mode: "edit"; id: string }
  >(null);
  const [promptName, setPromptName] = useState("");
  const [promptText, setPromptText] = useState("");
  const closeEditor = () => {
    setPromptEditor(null);
    setPromptName("");
    setPromptText("");
  };
  const savePrompt = useMutation({
    mutationFn: async () => {
      const name = promptName.trim();
      const text = promptText.trim();
      if (promptEditor?.mode === "edit") {
        await updateUserPrompt({ data: { id: promptEditor.id, name, text } });
        return promptEditor.id;
      }
      const created = (await saveUserPrompt({ data: { name, text } })) as SavedPrompt;
      return created.id;
    },
    onSuccess: (id) => {
      qc.invalidateQueries({ queryKey: ["prompts", userId] });
      setSelectedPromptId(id);
      toast.success(promptEditor?.mode === "edit" ? "Prompt updated" : "Prompt saved");
      closeEditor();
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Could not save prompt"),
  });
  const removePrompt = useMutation({
    mutationFn: (id: string) => deleteUserPrompt({ data: { id } }),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["prompts", userId] });
      if (selectedPromptId === id) setSelectedPromptId("default");
      toast.success("Prompt deleted");
    },
    onError: (e: unknown) =>
      toast.error(e instanceof Error ? e.message : "Could not delete prompt"),
  });

  const { data: batches, error: batchesErr } = useQuery({
    queryKey: ["batches", userId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("batches")
        .select("id,title,total,completed,failed,status,created_at")
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw new Error(error.message);
      return data ?? [];
    },
    // Only poll while at least one batch is still processing.
    refetchInterval: (query) => {
      const list = query.state.data as { status?: string }[] | undefined;
      const active = list?.some((b) => b.status === "processing");
      return active ? 3000 : false;
    },
    retry: 1,
  });

  const create = useMutation({
    mutationFn: (pdf?: { title: string; rawText: string }) =>
      createBatch({
        data: {
          title: pdf?.title || title || `Batch ${new Date().toLocaleString()}`,
          rawText: pdf?.rawText ?? rawText,
          // PDF questions are solved exactly like General (any language).
          subjectType: subjectType === "pdf" ? "gk_english" : subjectType,
          solutionLength,
          optionCount,
        },
      }),
    onSuccess: (res) => {
      toast.success(`Started processing ${res.total} questions`);
      setRawText("");
      setTitle("");
      qc.invalidateQueries({ queryKey: ["batches"] });
      qc.invalidateQueries({ queryKey: ["my-quota"] });
      nav({ to: "/batch/$id", params: { id: res.batchId } });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Could not start batch"),
  });

  const remove = useMutation({
    mutationFn: (batchId: string) => deleteBatch({ data: { batchId } }),
    onSuccess: () => {
      toast.success("Batch deleted");
      qc.invalidateQueries({ queryKey: ["batches"] });
      qc.invalidateQueries({ queryKey: ["my-quota"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Could not delete batch"),
  });

  const { data: quota } = useQuery({
    queryKey: ["my-quota", userId],
    queryFn: () => getMyQuota({ data: {} } as any),
    staleTime: 30_000,
    retry: 1,
  });
  const detected = rawText.trim()
    ? (subjectType === "subjective" ? parseSubjective(rawText) : parseQuestions(rawText)).length
    : 0;
  const remaining =
    quota?.limit === null || quota?.limit === undefined
      ? null
      : Math.max(0, quota.limit - quota.used);
  const apiRemaining =
    quota?.apiLimit === null || quota?.apiLimit === undefined
      ? null
      : Math.max(0, quota.apiLimit - (quota.apiUsed ?? 0));
  const overLimit =
    (remaining !== null && detected > remaining) ||
    (apiRemaining !== null && detected > apiRemaining);

  async function handlePdfUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    input.value = ""; // allow choosing the same file again
    if (!file) return;
    if (file.type && file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)) {
      setPdfError("Please choose a PDF file.");
      return;
    }
    setPdfError(null);
    setPdfBusy(true);
    try {
      setPdfPhase("read");
      const { pdfToTextWithPrompt } = await import("@/lib/pdf-to-text");
      const activePrompt =
        selectedPromptId === "default"
          ? undefined
          : prompts.find((p) => p.id === selectedPromptId)?.text;
      const { text, promptFailed } = await pdfToTextWithPrompt(
        file,
        activePrompt,
        (done, total) => setPdfProgress({ done, total }),
        () => setPdfPhase("prompt"),
      );
      if (promptFailed) {
        toast.warning("The custom prompt could not be applied; the PDF's own questions were used.");
      }
      const count = parseQuestions(text).length;
      if (count === 0) {
        throw new Error("No questions were found in this PDF.");
      }
      if (
        (remaining !== null && count > remaining) ||
        (apiRemaining !== null && count > apiRemaining)
      ) {
        throw new Error(`This PDF has ${count} questions, which exceeds your remaining quota.`);
      }
      const pdfTitle = title || file.name.replace(/\.[^/.]+$/, "");
      await create.mutateAsync({ title: pdfTitle, rawText: text });
    } catch (cause) {
      console.error(cause);
      setPdfError(cause instanceof Error ? cause.message : "Could not read this PDF.");
    } finally {
      setPdfBusy(false);
    }
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Dashboard</h1>
        <p className="text-muted-foreground mt-1">
          Paste raw MCQs. Get perfectly formatted questions & step-by-step solutions.
        </p>
        {quota && (
          <div className={`mt-3 flex flex-wrap items-center gap-2 text-xs`}>
            <div
              className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 ${remaining !== null && detected > remaining ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"}`}
            >
              <span className="font-medium text-foreground">Questions:</span>
              {quota.limit === null ? (
                <span>{quota.used.toLocaleString()} · unlimited</span>
              ) : (
                <span>
                  {quota.used.toLocaleString()} / {quota.limit.toLocaleString()}{" "}
                  <span className="opacity-70">({(remaining ?? 0).toLocaleString()} left)</span>
                </span>
              )}
            </div>
            <div
              className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 ${apiRemaining !== null && detected > apiRemaining ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"}`}
            >
              <span className="font-medium text-foreground">API calls:</span>
              {quota.apiLimit === null || quota.apiLimit === undefined ? (
                <span>{(quota.apiUsed ?? 0).toLocaleString()} · unlimited</span>
              ) : (
                <span>
                  {(quota.apiUsed ?? 0).toLocaleString()} / {quota.apiLimit.toLocaleString()}{" "}
                  <span className="opacity-70">({(apiRemaining ?? 0).toLocaleString()} left)</span>
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>New batch</CardTitle>
          <CardDescription>
            Paste any number of questions (numbered like "374.", "375.", etc.) — we'll split, solve,
            and format them.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Input
            placeholder="Batch title (optional)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label className="text-xs font-medium">Subject type</Label>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={subjectType === "gk_english" ? "default" : "outline"}
                  onClick={() => setSubjectType("gk_english")}
                  disabled={pdfBusy}
                  className="flex-1"
                >
                  General (any language)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={subjectType === "math" ? "default" : "outline"}
                  onClick={() => setSubjectType("math")}
                  disabled={pdfBusy}
                  className="flex-1"
                >
                  Math
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={subjectType === "subjective" ? "default" : "outline"}
                  onClick={() => setSubjectType("subjective")}
                  disabled={pdfBusy}
                  className="flex-1"
                  title="Reading passage sets: the paragraph at the top is kept"
                >
                  Subjective
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={subjectType === "pdf" ? "default" : "outline"}
                  onClick={() => setSubjectType("pdf")}
                  disabled={pdfBusy}
                  className="flex-1"
                  title="Upload a PDF: its questions are read and solved directly"
                >
                  PDF to MCQ
                </Button>
              </div>
            </div>
            <div className="space-y-2">
              <Label className="text-xs font-medium">Solution length</Label>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={solutionLength === "normal" ? "default" : "outline"}
                  onClick={() => setSolutionLength("normal")}
                  className="flex-1"
                >
                  Normal
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={solutionLength === "long" ? "default" : "outline"}
                  onClick={() => setSolutionLength("long")}
                  className="flex-1"
                >
                  Long (detailed)
                </Button>
              </div>
            </div>
            <div className="space-y-2">
              <Label className="text-xs font-medium">Options</Label>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={optionCount === 4 ? "default" : "outline"}
                  onClick={() => setOptionCount(4)}
                  className="flex-1"
                >
                  4 options
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={optionCount === 5 ? "default" : "outline"}
                  onClick={() => setOptionCount(5)}
                  className="flex-1"
                >
                  5 options
                </Button>
              </div>
            </div>
          </div>
          {isPdf ? (
            <div className="space-y-2">
              <div className="space-y-2 border-t border-border/50 pt-3">
                <Label className="text-sm font-medium">Custom Prompt (Optional)</Label>
                <div className="flex flex-wrap gap-2 items-center">
                  <Button
                    type="button"
                    size="sm"
                    variant={selectedPromptId === "default" ? "default" : "outline"}
                    onClick={() => setSelectedPromptId("default")}
                    disabled={pdfBusy}
                  >
                    Default (No extra prompt)
                  </Button>
                  {prompts.map((p) => (
                    <div key={p.id} className="flex items-center rounded-md">
                      <Button
                        type="button"
                        size="sm"
                        variant={selectedPromptId === p.id ? "default" : "outline"}
                        onClick={() => setSelectedPromptId(p.id)}
                        disabled={pdfBusy}
                        className="rounded-r-none"
                      >
                        {p.name}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="rounded-none border-l-0 px-2"
                        title="Edit prompt"
                        disabled={pdfBusy}
                        onClick={() => {
                          setPromptEditor({ mode: "edit", id: p.id });
                          setPromptName(p.name);
                          setPromptText(p.text);
                          setSelectedPromptId(p.id);
                        }}
                      >
                        ✎
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="rounded-l-none border-l-0 px-2 text-destructive hover:text-destructive"
                        title="Delete prompt"
                        disabled={pdfBusy || removePrompt.isPending}
                        onClick={() => {
                          if (window.confirm(`Delete the prompt "${p.name}"?`))
                            removePrompt.mutate(p.id);
                        }}
                      >
                        ✕
                      </Button>
                    </div>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="border-dashed"
                    disabled={pdfBusy}
                    onClick={() => {
                      setPromptEditor({ mode: "new" });
                      setPromptName("");
                      setPromptText("");
                    }}
                  >
                    + New Prompt
                  </Button>
                </div>
                {promptEditor && (
                  <div className="rounded-md border border-border p-3 space-y-2 bg-secondary/10">
                    <Input
                      placeholder="Prompt name (e.g. Current affairs)"
                      value={promptName}
                      onChange={(e) => setPromptName(e.target.value)}
                    />
                    <Textarea
                      className="min-h-[120px]"
                      placeholder="Write or paste your prompt here…"
                      value={promptText}
                      onChange={(e) => setPromptText(e.target.value)}
                    />
                    <div className="flex gap-2 justify-end">
                      <Button type="button" size="sm" variant="ghost" onClick={closeEditor}>
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={savePrompt.isPending || !promptName.trim() || !promptText.trim()}
                        onClick={() => savePrompt.mutate()}
                      >
                        {savePrompt.isPending
                          ? "Saving…"
                          : promptEditor.mode === "edit"
                            ? "Update Prompt"
                            : "Save Prompt"}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
              <div className="relative border-2 border-dashed border-border/60 hover:border-primary/50 rounded-xl p-10 flex flex-col items-center justify-center text-center bg-secondary/5 hover:bg-secondary/10 transition-all">
                <input
                  type="file"
                  accept="application/pdf,.pdf"
                  onChange={handlePdfUpload}
                  disabled={pdfBusy || create.isPending}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
                />
                <p className="text-sm font-medium pointer-events-none">
                  {pdfBusy ? "Reading PDF…" : "Click or drag a PDF file here"}
                </p>
                <p className="text-xs text-muted-foreground mt-1 pointer-events-none">
                  Questions are read from the PDF and solved with {optionCount} options.
                </p>
              </div>
              {pdfBusy && (
                <div className="flex items-center gap-2 text-xs">
                  <div className="h-1.5 flex-1 bg-secondary rounded-full overflow-hidden">
                    <div
                      className="h-full bg-primary transition-all duration-300"
                      style={{
                        width: `${(pdfProgress.done / Math.max(1, pdfProgress.total)) * 100}%`,
                      }}
                    />
                  </div>
                  <span className="tabular-nums">
                    {create.isPending
                      ? "Starting…"
                      : pdfPhase === "prompt"
                        ? "Applying your prompt…"
                        : `Reading page ${pdfProgress.done} / ${pdfProgress.total}`}
                  </span>
                </div>
              )}
              {pdfError && <p className="text-sm text-destructive">{pdfError}</p>}
            </div>
          ) : (
            <Textarea
              className="min-h-[300px] font-mono text-sm"
              placeholder="Paste MCQs here…"
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
            />
          )}
          {!isPdf && (
            <div className="flex justify-between items-center">
              <div className="text-xs text-muted-foreground">
                {rawText.trim() ? (
                  <>
                    {detected} questions detected
                    {overLimit && (
                      <span className="ml-1 text-destructive">
                        · exceeds your remaining quota ({(remaining ?? 0).toLocaleString()} left)
                      </span>
                    )}
                  </>
                ) : (
                  "Waiting for input…"
                )}
              </div>
              <Button
                size="lg"
                disabled={!rawText.trim() || create.isPending || overLimit}
                onClick={() => create.mutate(undefined)}
              >
                {create.isPending ? "Starting…" : "Process batch"}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="space-y-3">
        <h2 className="text-lg font-semibold">Recent batches</h2>
        {batchesErr && (
          <p className="text-sm text-destructive">
            Could not load batches:{" "}
            {batchesErr instanceof Error ? batchesErr.message : String(batchesErr)}
          </p>
        )}
        {batches && batches.length > 0 ? (
          <div className="grid gap-3">
            {batches.map((b) => {
              const busy = remove.isPending && remove.variables === b.id;
              return (
                <Card key={b.id} className="hover:border-primary/50 transition-colors">
                  <CardContent className="py-4 flex items-center justify-between gap-4">
                    <Link to="/batch/$id" params={{ id: b.id }} className="min-w-0 flex-1 block">
                      <div className="font-medium truncate">{b.title}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {formatDistanceToNow(new Date(b.created_at), { addSuffix: true })} ·{" "}
                        {b.completed}/{b.total} done{b.failed > 0 ? ` · ${b.failed} failed` : ""} ·{" "}
                        {b.status}
                      </div>
                    </Link>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (
                          !window.confirm(
                            `Delete "${b.title}"? This removes all its questions and cannot be undone.`,
                          )
                        )
                          return;
                        remove.mutate(b.id);
                      }}
                      className="shrink-0 text-destructive hover:text-destructive hover:bg-destructive/10"
                    >
                      {busy ? "…" : "Delete"}
                    </Button>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No batches yet.</p>
        )}
      </div>
    </div>
  );
}
