import { io } from "next/cache";
import { type ReactNode, Suspense, ViewTransition } from "react";
import { ChatToggle } from "@/components/chat-bot/chat-toggle";
import { Menu } from "@/components/menu";
import { ScrollAwareHeader } from "@/components/scroll-aware-header";
import { SearchDialog } from "@/components/search-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type { Messages } from "@/get-dictionary";
import { getAllowList } from "@/lib/actions";
import { getDoubanTop250 } from "@/lib/actions/douban";
import { getRecommendations } from "@/lib/actions/recommendations";
import { getCurrentSession } from "@/lib/auth-utils";
import {
  hasAuth,
  hasChatbot,
  hasCmsAdmin,
  hasDoubanTop250,
} from "@/lib/features";
import { AllowlistDialog } from "./allowlist-dialog";
import { AuthButtons } from "./auth-buttons";
import ColorSchemeToggle from "./color-scheme-toggle-client";
import { EmojiLogo } from "./emoji-logo";

export default function Header({ messages }: { messages: Messages }) {
  return (
    <HeaderShell>
      {/* Logo and Navigation */}
      <div className="flex items-center gap-4">
        <EmojiLogo />

        <Suspense
          fallback={<HeaderMenuLoading label={messages.common.loading} />}
        >
          <HeaderMenu messages={messages} />
        </Suspense>
      </div>

      {/* Search and Sign In */}
      <div className="flex items-center gap-4">
        <Suspense fallback={<Skeleton className="size-9" aria-hidden="true" />}>
          <HeaderSearchAndChat messages={messages} />
        </Suspense>
        <ColorSchemeToggle aria-label={messages.common["color-scheme"]} />
        <Suspense fallback={null}>
          <HeaderAuth messages={messages} />
        </Suspense>
      </div>
    </HeaderShell>
  );
}

function HeaderShell({ children }: { children: ReactNode }) {
  return (
    <ScrollAwareHeader>
      <div className="px-4 sm:px-6 md:px-8 lg:px-10">
        <div className="flex flex-wrap items-center justify-between min-h-16 gap-x-4 gap-y-2 py-2">
          {children}
        </div>
      </div>
    </ScrollAwareHeader>
  );
}

function HeaderMenuLoading({ label }: { label: string }) {
  return (
    <div className="flex items-center" role="status" aria-label={label}>
      <Skeleton className="hidden md:block h-9 w-32" />
      <Skeleton className="md:hidden size-9" />
    </div>
  );
}

async function HeaderMenu({ messages }: { messages: Messages }) {
  // Optional service settings are supplied when the container starts. Keep
  // their menu tree out of build-time HTML so it matches the streamed RSC tree.
  await io();
  const authEnabled = hasAuth();
  const doubanEnabled = hasDoubanTop250();
  const [recommendationsResult, doubanResult] = await Promise.allSettled([
    getRecommendations(),
    doubanEnabled ? getDoubanTop250(0, 50) : [],
  ]);
  const recommendations =
    recommendationsResult.status === "fulfilled"
      ? recommendationsResult.value
      : [];
  const doubanItems =
    doubanResult.status === "fulfilled" ? doubanResult.value : [];
  if (recommendationsResult.status === "rejected") {
    console.error(
      "Failed to load header recommendations:",
      recommendationsResult.reason,
    );
  }
  if (doubanResult.status === "rejected") {
    console.error("Failed to load header ranking:", doubanResult.reason);
  }

  if (!authEnabled) {
    return (
      <Menu
        recommendations={recommendations}
        doubanItems={doubanItems}
        dictionary={messages}
        doubanEnabled={doubanEnabled}
        cmsAdminEnabled={false}
      />
    );
  }

  return (
    <Suspense
      fallback={
        <Menu
          recommendations={recommendations}
          doubanItems={doubanItems}
          dictionary={messages}
          doubanEnabled={doubanEnabled}
          cmsAdminEnabled={false}
        />
      }
    >
      <SuspendedMenu
        recommendations={recommendations}
        doubanItems={doubanItems}
        dictionary={messages}
        doubanEnabled={doubanEnabled}
        authEnabled={authEnabled}
      />
    </Suspense>
  );
}

async function HeaderSearchAndChat({ messages }: { messages: Messages }) {
  await io();
  const recommendations = await getRecommendations().catch((error) => {
    console.error("Failed to load search recommendations:", error);
    return [];
  });

  return (
    <>
      <SearchDialog dictionary={messages} recommendations={recommendations} />
      {hasAuth() && hasChatbot() ? (
        <Suspense fallback={null}>
          <SuspendedChatToggle dictionary={messages.chat} />
        </Suspense>
      ) : null}
    </>
  );
}

async function HeaderAuth({ messages }: { messages: Messages }) {
  await io();
  return hasAuth() ? <AuthButtons dictionary={messages.auth} /> : null;
}

async function SuspendedMenu({
  recommendations,
  doubanItems,
  dictionary,
  doubanEnabled,
  authEnabled,
}: {
  recommendations: Awaited<ReturnType<typeof getRecommendations>>;
  doubanItems: Awaited<ReturnType<typeof getDoubanTop250>>;
  dictionary: Messages;
  doubanEnabled: boolean;
  authEnabled: boolean;
}) {
  const isRealUser = await hasRegisteredUser();

  return (
    <Menu
      recommendations={recommendations}
      doubanItems={doubanItems}
      dictionary={dictionary}
      doubanEnabled={doubanEnabled}
      cmsAdminEnabled={hasCmsAdmin() && isRealUser}
    >
      {authEnabled && isRealUser ? (
        <ViewTransition>
          <SuspendedAllowlistDialog messages={dictionary} />
        </ViewTransition>
      ) : null}
    </Menu>
  );
}

async function SuspendedAllowlistDialog({ messages }: { messages: Messages }) {
  const emailsPromise = getAllowList();

  return (
    <AllowlistDialog emailsPromise={emailsPromise} dictionary={messages} />
  );
}

async function SuspendedChatToggle({
  dictionary,
}: {
  dictionary: Messages["chat"];
}) {
  if (!hasChatbot() || !(await hasRegisteredUser())) return null;

  return <ChatToggle dictionary={dictionary} />;
}

async function hasRegisteredUser() {
  if (!hasAuth()) return false;

  const session = await getCurrentSession().catch(() => null);
  return Boolean(session && !session.user.isAnonymous);
}
