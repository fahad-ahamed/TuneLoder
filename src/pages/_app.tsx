import type { AppProps } from "next/app";
import "@/app/globals.css";
import { Toaster } from "@/components/ui/sonner";
import DownloadManager from "@/components/dl-manager";

export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <Component {...pageProps} />
      {/* global background-download manager — survives navigation + reloads */}
      <DownloadManager />
      <Toaster theme="system" position="bottom-right" richColors />
    </>
  );
}
