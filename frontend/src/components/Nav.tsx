/**
 * Operator console chrome: the header bar and the left control rail.
 *
 * Each sits in its own grid cell in SpaceWeatherVisualization, so nothing
 * overlaps at any width. The scene viewport, telemetry column and assistant
 * live alongside.
 */

import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import { Fingerprint } from 'lucide-react';
import { LayerToggles } from './ui/LayerToggles';
import { ScreenshotButton } from './ui/ScreenshotButton';
import { PerformanceMonitor } from './ui/PerformanceMonitor';
import { StatusBadge } from './brand/StatusBadge';
import { FEED_LABEL, type FeedState } from '@/lib/readout-status';
import type { LayerVisibility } from './types';

export function ConsoleHeader({
    feed,
    summary,
    actions,
}: {
    feed: FeedState;
    /** One line under the title, e.g. tracked-object count. */
    summary?: string;
    /** Page-specific links and status pills. */
    actions?: ReactNode;
}) {
    // Toasts sit just below the header (components/ui/sonner.tsx). It wraps to two or three rows
    // with more links and pills, so its real bottom edge is published, not a fixed offset.
    const headerRef = useRef<HTMLElement>(null);
    useLayoutEffect(() => {
        const el = headerRef.current;
        if (!el) return;
        const root = document.documentElement;
        const publish = () => root.style.setProperty('--console-header-bottom', `${Math.round(el.getBoundingClientRect().bottom) + 12}px`);
        publish();
        const observer = new ResizeObserver(publish);
        observer.observe(el);
        return () => {
            observer.disconnect();
            root.style.removeProperty('--console-header-bottom');
        };
    }, []);

    return (
        <header ref={headerRef} className="pointer-events-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-charcoal bg-panel/95 px-4 py-3 animate-fade-in-up">
            <div className="flex min-w-0 items-center gap-4">
                {/* Brand Book: clear space is half the symbol height, so 32 px tall with a 16 px gap. The title names it. */}
                <img src="/gauss-aurora-mark.svg" alt="" width={78} height={32} className="hidden h-8 w-auto shrink-0 sm:block" />
                <div className="min-w-0">
                    <p className="brand-label">01_OPERATOR_CONSOLE</p>
                    <h1 className="text-xl font-semibold leading-tight">Gauss Aurora</h1>
                    {summary && <p className="mt-0.5 text-xs text-muted-foreground">{summary}</p>}
                </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
                {actions}
                <PerformanceMonitor />
                {/* The one lime element in the console: is the feed live? */}
                <StatusBadge tone={feed === 'live' ? 'signal' : 'caution'} pulse={feed === 'live'}>
                    {FEED_LABEL[feed]}
                </StatusBadge>
                <Link
                    to="/account/security"
                    title="Passkeys and sign-in"
                    className="flex h-9 w-9 items-center justify-center rounded-md border border-charcoal transition-colors hover:border-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                    <Fingerprint className="h-4 w-4" aria-hidden="true" />
                    <span className="sr-only">Passkeys and sign-in</span>
                </Link>
            </div>
        </header>
    );
}

export function ControlRail({
    layers,
    onToggle,
    canvasRef,
    children,
}: {
    layers: LayerVisibility;
    onToggle: (layer: keyof LayerVisibility) => void;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** Extra controls after the layer switches (encoding, fidelity). */
    children?: ReactNode;
}) {
    return (
        <nav aria-label="Scene controls" className="pointer-events-auto flex flex-col gap-2 animate-fade-in-up">
            <LayerToggles layers={layers} onToggle={onToggle} label="02_LAYERS" />
            {children}
            <ScreenshotButton canvasRef={canvasRef} />
        </nav>
    );
}
