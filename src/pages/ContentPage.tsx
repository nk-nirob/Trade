import { useEffect } from 'react'
import Footer from '../components/Footer'
import Navbar from '../components/Navbar'
import { CONTENT_PAGES, contentPageBySlug } from '../seo/contentPages'
import type { ContentPageSlug } from '../services/appMode'

export default function ContentPage({
  slug,
  onGoHome,
  onGoTrade,
  onGoSignIn,
}: {
  slug: ContentPageSlug
  onGoHome?: () => void
  onGoTrade?: () => void
  onGoSignIn?: () => void
}) {
  const page = contentPageBySlug(slug) ?? CONTENT_PAGES[0]

  useEffect(() => {
    document.title = page.title
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute('content', page.description)
    document
      .querySelector('link[rel="canonical"]')
      ?.setAttribute('href', `https://cryptonixx.vercel.app/${page.slug}`)
  }, [page])

  const related = CONTENT_PAGES.filter((p) => p.slug !== page.slug).slice(0, 6)

  return (
    <div className="min-h-screen bg-ink-950 text-slate-200">
      <Navbar page="home" onGoHome={onGoHome} onGoTrade={onGoTrade} onGoSignIn={onGoSignIn} />
      <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6 sm:py-14 lg:px-8">
        <nav aria-label="Breadcrumb" className="mb-6 text-sm text-slate-400">
          <a href="/" className="hover:text-white">Home</a>
          <span aria-hidden="true"> / </span>
          <span aria-current="page" className="text-slate-200">{page.label}</span>
        </nav>
        <article>
          <h1 className="text-3xl font-bold tracking-tight text-white sm:text-4xl">{page.h1}</h1>
          <p className="mt-5 text-base leading-relaxed text-slate-300 sm:text-lg">{page.intro}</p>
          {page.sections.map((section) => (
            <section key={section.h2} className="mt-10">
              <h2 className="text-xl font-bold tracking-tight text-white sm:text-2xl">{section.h2}</h2>
              {section.paragraphs.map((paragraph) => (
                <p key={paragraph.slice(0, 48)} className="mt-3 leading-relaxed text-slate-400">
                  {paragraph}
                </p>
              ))}
              {section.bullets && (
                <ul className="mt-4 list-disc space-y-2 pl-6 text-slate-400">
                  {section.bullets.map((bullet) => (
                    <li key={bullet}>{bullet}</li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </article>

        <section aria-labelledby="related-heading" className="mt-14 rounded-2xl border border-white/10 bg-ink-900 p-6">
          <h2 id="related-heading" className="text-lg font-bold text-white">Learn more about CRYPTONIXX</h2>
          <ul className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
            <li><a className="text-accent hover:underline" href="/trade">Open the crypto trading dashboard</a></li>
            <li><a className="text-accent hover:underline" href="/signup">Create a free Demo account</a></li>
            {related.map((item) => (
              <li key={item.slug}>
                <a className="text-accent hover:underline" href={`/${item.slug}`}>{item.label}</a>
              </li>
            ))}
          </ul>
        </section>
      </main>
      <Footer onGoTrade={onGoTrade} />
    </div>
  )
}
