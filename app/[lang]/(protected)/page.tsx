import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { HomeSearch } from "@/components/home-search";
import { SearchTagline } from "@/components/search-tagline";
import { getDictionary, type Messages } from "@/get-dictionary";
import type { Locale } from "@/i18n-config";
import { getInitialSearchResults } from "@/lib/actions/content";
import type { Video } from "@/lib/adapters/types";
import { hasCmsAdmin } from "@/lib/features";
import { getPublicCatalog } from "@/lib/public-catalog";
import { absoluteUrl, JsonLdScript } from "@/lib/seo";
import { MissingApiSourcesError } from "@/lib/source-provider";

export async function generateMetadata({
  searchParams,
}: PageProps<"/[lang]">): Promise<Metadata> {
  const { q } = await searchParams;
  return q ? { robots: { index: false, follow: true }, alternates: null } : {};
}

export default async function Home(props: {
  params: Promise<{ lang: Locale }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { lang } = await props.params;
  const dict = await getDictionary(lang);

  return (
    <main className="flex flex-1 flex-col">
      <JsonLdScript
        data={{
          "@context": "https://schema.org",
          "@type": "WebPage",
          "@id": absoluteUrl(`/${lang}#webpage`),
          url: absoluteUrl(`/${lang}`),
          name: dict["brand-name"],
          description: dict["root-description"],
          inLanguage: lang,
          isPartOf: { "@id": absoluteUrl("/#website") },
        }}
      />
      <Suspense fallback={<HomeSearchLoading dictionary={dict} />}>
        <HomeSearchWithInitialResults
          dictionary={dict}
          lang={lang}
          searchParams={props.searchParams}
        />
      </Suspense>
    </main>
  );
}

async function HomeSearchWithInitialResults({
  dictionary,
  lang,
  searchParams,
}: {
  dictionary: Messages;
  lang: Locale;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const resolvedSearchParams = await searchParams;
  const q =
    typeof resolvedSearchParams.q === "string"
      ? resolvedSearchParams.q
      : undefined;
  const initialResults: Video[] = [];

  if (q) {
    try {
      initialResults.push(...(await getInitialSearchResults(q)));
    } catch (error) {
      if (error instanceof MissingApiSourcesError) {
        if (hasCmsAdmin()) {
          redirect(`/${lang}/verify-cms`);
        }
        console.error("No CMS sources configured.");
      }
      console.error("SSR search failed:", error);
    }
  }

  return (
    <HomeSearch
      key={q || "empty"}
      dictionary={dictionary}
      initialQuery={q}
      initialResults={initialResults}
    >
      <Suspense fallback={null}>
        <PublicTitles lang={lang} dictionary={dictionary} />
      </Suspense>
    </HomeSearch>
  );
}

async function PublicTitles({
  lang,
  dictionary,
}: {
  lang: Locale;
  dictionary: Messages;
}) {
  const catalog = await getPublicCatalog();
  if (!catalog?.length) return null;

  return (
    <nav
      aria-label={dictionary.header.recommended}
      className="absolute inset-x-0 top-full mt-4 flex min-w-0 items-center justify-start gap-3 px-1 text-sm text-muted-foreground"
    >
      <span className="shrink-0 font-medium text-foreground">
        {dictionary.header.recommended}
      </span>
      <div className="flex min-w-0 gap-4 overflow-x-auto py-2 no-scrollbar">
        {catalog.slice(0, 20).map(({ path, title }) => (
          <Link
            key={`/${lang}${path}`}
            href={`/${lang}${path}`}
            prefetch={false}
            className="block max-w-52 shrink-0 truncate underline decoration-muted-foreground/35 underline-offset-4 transition-colors hover:text-primary focus-visible:text-primary"
          >
            {title}
          </Link>
        ))}
      </div>
    </nav>
  );
}

function HomeSearchLoading({ dictionary }: { dictionary: Messages }) {
  const [brandLead, ...brandRest] = dictionary["brand-name"].split(" ");
  const brandTail = brandRest.join(" ");

  return (
    <div className="flex flex-col px-2 md:px-4 lg:px-6 max-w-7xl mx-auto w-full relative z-10">
      <div className="transition-all duration-700 ease-[cubic-bezier(0.23,1,0.32,1)] flex flex-col items-center justify-center h-[70vh]">
        <div className="w-full max-w-2xl space-y-8">
          <div className="text-center space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-1000">
            <h1 className="typography-heading whitespace-nowrap text-[clamp(2rem,12vw,4.5rem)] font-black tracking-tighter text-foreground">
              {brandLead}
              {brandTail && (
                <>
                  {" "}
                  <span className="text-primary italic">{brandTail}</span>
                </>
              )}
            </h1>
            <SearchTagline dictionary={dictionary} />
          </div>

          <div className="group relative">
            <div className="absolute inset-0 bg-primary/20 blur-3xl transition-all duration-500 rounded-full opacity-50" />
            <div className="relative flex items-center">
              <input
                name="query"
                type="text"
                readOnly
                placeholder={dictionary.header["search-placeholder"]}
                className="w-full h-16 md:h-20 bg-secondary/40 backdrop-blur-xl border-2 border-border rounded-2xl px-6 text-xl md:text-2xl text-foreground placeholder:text-muted-foreground/50 outline-none transition-all duration-300 shadow-2xl animate-caret-cycle"
                autoComplete="off"
                aria-label={dictionary.common.loading}
              />
              <div className="absolute right-6">
                <div className="h-6 w-6 rounded-full border-2 border-primary border-t-transparent animate-spin" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
