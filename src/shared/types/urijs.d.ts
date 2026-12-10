/** Typed subset of the already pinned URI.js query codec; actual implementation comes from the existing dependency. */
declare module 'urijs' {
  const URI: {
    parseQuery(query: string): Record<string, string | string[] | null>;
    buildQuery(query: Record<string, unknown>): string;
  };
  export default URI;
}
