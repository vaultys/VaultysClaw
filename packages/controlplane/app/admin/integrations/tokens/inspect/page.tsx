import PageChrome from "@/components/layout/PageChrome";
import TokenInspector from "./TokenInspector";

/** Paste a token, see what each check says (docs/WAG_TOKENS.md §8). */
export default function InspectTokenPage() {
  return (
    <div className="max-w-3xl space-y-4 p-6">
      <PageChrome
        toolbar={{
          title: "Inspect a token",
          description: "Why is it accepted or refused?",
        }}
        breadcrumbs={[
          { label: "Integrations", href: "/admin/integrations?tab=services" },
          { label: "Inspect a token" },
        ]}
      />
      <TokenInspector />
    </div>
  );
}
