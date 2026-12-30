export type KatexModule = typeof import('katex').default

const KATEX_CSS_HREF = '/assets/katex.css'
const KATEX_CSS_SELECTOR = 'link[data-tycho-katex="1"]'

let loadedKatex: KatexModule | null = null
let loadingPromise: Promise<KatexModule> | null = null

function ensureKatexStylesheet(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.head.querySelector(KATEX_CSS_SELECTOR)) return
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = KATEX_CSS_HREF
  link.setAttribute('data-tycho-katex', '1')
  document.head.append(link)
}

export function getLoadedKatex(): KatexModule | null {
  return loadedKatex
}

export function loadKatex(): Promise<KatexModule> {
  ensureKatexStylesheet()
  if (loadedKatex) return Promise.resolve(loadedKatex)
  if (!loadingPromise) {
    loadingPromise = import('katex')
      .then((mod) => {
        const resolved = (mod.default ?? mod) as KatexModule
        loadedKatex = resolved
        return resolved
      })
      .catch((err) => {
        loadingPromise = null
        throw err
      })
  }
  return loadingPromise
}

export function renderKatexToHtml(
  katex: KatexModule,
  tex: string,
  displayMode: boolean,
): string {
  return katex.renderToString(tex, {
    displayMode,
    throwOnError: false,
    strict: false,
    output: 'htmlAndMathml',
    trust: false,
    maxExpand: 200,
    maxSize: 40,
  })
}
