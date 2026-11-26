import Link from "next/link";
import { EmptyState, TopBar } from "../components/ui";

export default function NotFound() {
  return (
    <div className="flex min-h-full flex-col">
      <TopBar crumbs={[{ label: "Projects", href: "/" }]} />
      <main className="mx-auto w-full max-w-3xl px-4 py-8">
        <EmptyState level={1} title="Page not found" action={<Link className="text-sm font-medium text-accent" href="/">Back to projects</Link>}>
          The address may be mistyped, or the page may have moved.
        </EmptyState>
      </main>
    </div>
  );
}
