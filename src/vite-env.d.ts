/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_BREEZ_API_KEY: string
    /** Platform-controlled destination for the per-payment fee. */
    readonly VITE_PLATFORM_FEE_ADDRESS: string
    /** PostHog project API key (phc_...). Analytics stays off when empty. */
    readonly VITE_POSTHOG_KEY: string
    /** PostHog ingestion host, e.g. https://us.i.posthog.com or https://eu.i.posthog.com */
    readonly VITE_POSTHOG_HOST: string
}

interface ImportMeta {
    readonly env: ImportMetaEnv
}