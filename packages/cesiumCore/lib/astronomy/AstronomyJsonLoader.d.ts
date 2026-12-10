/** Explicit execution-side JSON capability; shared astronomy never imports DOM,fetch,main or Resource Worker implementations. */
export interface AstronomyJsonLoader {
    /** Load one real EOP/XYS document. Implementations own native request admission,sharing and cancellation. */
    loadJson(url: string, signal?: AbortSignal): Promise<unknown>;
}
