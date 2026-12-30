"use client";

import { Plus } from "lucide-react";
import * as React from "react";
import * as z from "zod";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { Messages } from "@/get-dictionary";
import { createApiSource } from "@/lib/actions/cms";
import DiscoveryPanel from "./discovery-panel";

const initialState = {
  success: false,
  timestamp: 0,
  message: "",
};

type FieldErrors = {
  name?: string;
  url?: string;
};

export default function SourceForm({
  dictionary,
  existingUrls,
  autoImport,
}: {
  autoImport?: boolean;
  existingUrls?: string[];
  dictionary: Messages["verify-cms"];
}) {
  const formSchema = React.useMemo(
    () =>
      z.object({
        name: z.string().min(1, dictionary["name-required"]),
        url: z.url(dictionary["url-invalid"]),
      }),
    [dictionary],
  );

  const [name, setName] = React.useState("");
  const [url, setUrl] = React.useState("");
  const [fieldErrors, setFieldErrors] = React.useState<FieldErrors>({});
  const nameInputRef = React.useRef<HTMLInputElement>(null);

  const [state, dispatch, isPending] = React.useActionState(
    createApiSource,
    initialState,
  );

  React.useEffect(() => {
    if (state.success) {
      setName("");
      setUrl("");
      setFieldErrors({});
    }
  }, [state]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    const parsed = formSchema.safeParse({ name: name.trim(), url: url.trim() });
    if (!parsed.success) {
      event.preventDefault();
      const flattened = z.flattenError(parsed.error).fieldErrors;
      setFieldErrors({
        name: flattened.name?.[0],
        url: flattened.url?.[0],
      });
      return;
    }
    setFieldErrors({});
  };

  const actionError =
    state.error === "UNAUTHORIZED"
      ? dictionary.unauthorized
      : state.error === "INVALID_SOURCE"
        ? dictionary["invalid-source"]
        : state.error === "CREATE_FAILED"
          ? dictionary["create-failed"]
          : state.error || "";

  return (
    <>
      {existingUrls && (
        <DiscoveryPanel
          dictionary={dictionary.discovery}
          autoImport={autoImport}
          existingUrls={existingUrls}
          onSelect={(selectedUrl) => {
            setName(new URL(selectedUrl).hostname);
            setUrl(selectedUrl);
            setFieldErrors({});
            requestAnimationFrame(() => {
              nameInputRef.current?.focus();
              nameInputRef.current?.select();
            });
          }}
        />
      )}
      <form
        action={dispatch}
        onSubmit={handleSubmit}
        className="w-full border p-4 rounded-lg bg-secondary border-border"
      >
        <FieldGroup className="gap-4 sm:flex-row sm:items-end">
          <Field
            data-invalid={fieldErrors.name ? true : undefined}
            className="sm:flex-1"
          >
            <FieldLabel htmlFor="source-name">{dictionary.name}</FieldLabel>
            <Input
              ref={nameInputRef}
              id="source-name"
              name="name"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (fieldErrors.name) {
                  setFieldErrors((prev) => ({ ...prev, name: undefined }));
                }
              }}
              aria-invalid={fieldErrors.name ? true : undefined}
              placeholder={dictionary["source-name"]}
              className="bg-background"
            />
            {fieldErrors.name && <FieldError>{fieldErrors.name}</FieldError>}
          </Field>
          <Field
            data-invalid={fieldErrors.url ? true : undefined}
            className="sm:flex-2"
          >
            <FieldLabel htmlFor="source-url">
              {dictionary["api-url"]}
            </FieldLabel>
            <Input
              id="source-url"
              name="url"
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
                if (fieldErrors.url) {
                  setFieldErrors((prev) => ({ ...prev, url: undefined }));
                }
              }}
              aria-invalid={fieldErrors.url ? true : undefined}
              placeholder={dictionary["api-url-placeholder"]}
              className="bg-background"
            />
            {fieldErrors.url && <FieldError>{fieldErrors.url}</FieldError>}
          </Field>
          <Button type="submit" disabled={isPending} className="shrink-0">
            {isPending ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Plus data-icon="inline-start" />
            )}
            {dictionary["add-source"]}
          </Button>
        </FieldGroup>
        {!state.success && actionError && (
          <FieldError className="mt-3">{actionError}</FieldError>
        )}
      </form>
    </>
  );
}
