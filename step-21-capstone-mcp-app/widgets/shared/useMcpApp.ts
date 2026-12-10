import { useEffect, useRef, useState } from "react";
import {
  App,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";

export interface ToolResultPayload<T> {
  data: T | null;
  rawText: string | null;
  isError: boolean;
  parseError: string | null;
}

export interface UseMcpAppState<TData, TInput = Record<string, unknown>> {
  app: App | null;
  connected: boolean;
  data: TData | null;
  setData: (next: TData | null) => void;
  toolInput: TInput | null;
  hostContext: McpUiHostContext | null;
  error: string | null;
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  document.documentElement.classList.toggle("dark", ctx.theme === "dark");
  // Step 19: pin the page's color-scheme to the host's theme. With "light dark" alone, a
  // browser set to dark mode gives the iframe a dark canvas even when the host is light,
  // and the (light-theme) dark text becomes unreadable.
  if (ctx.theme === "light" || ctx.theme === "dark") {
    document.documentElement.style.colorScheme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

export function extractPayload<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}): ToolResultPayload<T> {
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return {
      data: result.structuredContent as T,
      rawText: result.content?.[0]?.text ?? null,
      isError: Boolean(result.isError),
      parseError: null,
    };
  }

  const text = result.content?.find((c) => c.type === "text")?.text ?? null;
  if (!text) {
    return {
      data: null,
      rawText: null,
      isError: Boolean(result.isError),
      parseError: "Tool returned an empty result.",
    };
  }

  try {
    return {
      data: JSON.parse(text) as T,
      rawText: text,
      isError: Boolean(result.isError),
      parseError: null,
    };
  } catch (err) {
    return {
      data: null,
      rawText: text,
      isError: Boolean(result.isError),
      parseError: `Could not parse tool result as JSON (${err instanceof Error ? err.message : String(err)}).`,
    };
  }
}

export function useMcpApp<TData, TInput = Record<string, unknown>>(
  appInfo: { name: string; version: string }
): UseMcpAppState<TData, TInput> {
  const appRef = useRef<App | null>(null);
  const [connected, setConnected] = useState(false);
  const [data, setData] = useState<TData | null>(null);
  const [toolInput, setToolInput] = useState<TInput | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const app = new App(appInfo, {}, { autoResize: true });
    appRef.current = app;

    app.ontoolinput = (params) => {
      if (params?.arguments) {
        setToolInput(params.arguments as TInput);
      }
    };

    app.ontoolresult = (result) => {
      const parsed = extractPayload<TData>(result);
      if (parsed.parseError) {
        setError(parsed.parseError);
      } else {
        setError(null);
      }
      if (parsed.data !== null) {
        setData(parsed.data);
      }
    };

    app.ontoolcancelled = () => {
      setError("Tool call was cancelled.");
    };

    app.onhostcontextchanged = (ctx) => {
      setHostContext(ctx);
      applyHostContext(ctx);
    };

    let cancelled = false;
    app
      .connect()
      .then(() => {
        if (cancelled) return;
        setConnected(true);
        const ctx = app.getHostContext();
        if (ctx) {
          setHostContext(ctx);
          applyHostContext(ctx);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(`Failed to connect to host: ${err instanceof Error ? err.message : String(err)}`);
      });

    return () => {
      cancelled = true;
      appRef.current = null;
    };
  }, [appInfo.name, appInfo.version]);

  return {
    app: appRef.current,
    connected,
    data,
    setData,
    toolInput,
    hostContext,
    error,
  };
}
