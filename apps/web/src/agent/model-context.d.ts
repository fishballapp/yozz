/** WebMCP slice used by YOZZ (`webmcp-types` lags the spec; see docs/knowledge/webmcp.md). */
interface Document {
  readonly modelContext?: {
    registerTool: (
      tool: Readonly<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
        annotations?: Readonly<{
          readOnlyHint?: boolean;
          untrustedContentHint?: boolean;
          consequentialHint?: boolean;
        }>;
        execute: (input: unknown, options?: { readonly signal?: AbortSignal }) => Promise<unknown>;
      }>,
      options?: { signal?: AbortSignal },
    ) => Promise<undefined>;
  };
}
