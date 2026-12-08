import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentLoadingTask } from 'pdfjs-dist';
import type { PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url';
import { Problem } from '@/components/bits';
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';

export function PdfPreview({ blob, name }: { blob: Blob; name: string }) {
  const { t } = useI18n();
  const container = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [style, setStyle] = useState('');
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const host = container.current;
    if (!host) return;
    const controller = new AbortController();
    const { signal } = controller;
    let viewer: PDFViewer | undefined;
    let task: PDFDocumentLoadingTask | undefined;
    setReady(false);
    setError('');
    async function renderPdf(host: HTMLDivElement) {
      // The display library initializes the PDF.js API used by the web viewer.
      const pdfjs = await import('pdfjs-dist');
      const [{ PDFViewer, PDFLinkService, EventBus, LinkTarget }, data, css] = await Promise.all([
        import('pdfjs-dist/web/pdf_viewer.mjs'), blob.arrayBuffer(), import('pdfjs-dist/web/pdf_viewer.css?inline'),
      ]);
      if (signal.aborted) return;
      // PDF.js ships application-level :root and toolbar styles. Keep them inside this reader.
      setStyle('@scope ([data-pdf-preview]) {' + css.default.replaceAll(':root', ':scope') + '}');
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      const eventBus = new EventBus();
      const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer' });
      const options = { container: host, eventBus, linkService, abortSignal: signal,
        annotationMode: pdfjs.AnnotationMode.ENABLE, enableAutoLinking: false };
      const current = new PDFViewer(options);
      viewer = current;
      linkService.setViewer(current);
      eventBus.on('pagesinit', () => { current.currentScaleValue = 'page-width'; }, { signal });
      eventBus.on('pagerendered', (event: { error?: Error }) => {
        if (signal.aborted) return;
        if (event.error) setError(messageOf(event.error));
        else setReady(true);
      }, { signal });
      const resources = new URL(import.meta.env.BASE_URL + __PDFJS_ASSETS__, window.location.href).href;
      task = pdfjs.getDocument({ data, cMapUrl: resources + 'cmaps/', cMapPacked: true,
        standardFontDataUrl: resources + 'standard_fonts/', iccUrl: resources + 'iccs/',
        wasmUrl: resources + 'wasm/', useWasm: false });
      const document = await task.promise;
      if (signal.aborted) return;
      linkService.setDocument(document);
      current.setDocument(document);
    }
    void renderPdf(host).catch(reason => { if (!signal.aborted) setError(messageOf(reason)); });
    return () => {
      controller.abort();
      viewer?.setDocument(null);
      void task?.destroy();
    };
  }, [blob]);

  return <div data-pdf-preview="" className="relative min-h-[min(65vh,44rem)] flex-1">
    {style && <style>{style}</style>}
    <div ref={container} role="region" aria-label={name} tabIndex={0} aria-busy={!ready && !error}
      className="absolute inset-0 overflow-auto overscroll-contain bg-muted/30 outline-offset-[-2px]">
      <div className="pdfViewer" />
    </div>
    {error ? <Problem role="alert" className="absolute inset-x-3 top-3">{t('proj.preview.loadFailed', { reason: error })}</Problem>
      : !ready && <p role="status" className="pointer-events-none absolute left-3 top-3 text-xs text-muted-foreground">{t('common.loading')}</p>}
  </div>;
}
