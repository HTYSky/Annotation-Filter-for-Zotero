import { config } from "../../package.json";
import { getString } from "../utils/locale";
import { getPref } from "../utils/prefs";

export class ReaderAnnotationFilterFactory {
    private static _observerIntervals: Map<string, number> = new Map();
    private static _observerStartTimes: Map<string, number> = new Map();
    private static _notifierID: string | null = null;
    private static _debugLogged = new Set<string>();

    // Maximum time to keep polling for a reader (20 seconds is enough with proper event handling)
    private static readonly _MAX_POLL_TIME = 20000;

    /**
     * Register custom filter button in reader annotation sidebar
     * This adds a "TEST" button before the color/tag filter buttons
     */
    static registerCustomFilterButton() {
        ztoolkit.log("Registering custom annotation filter button");

        // First, process any already-open reader tabs (for when Zotero restarts with tabs open)
        ReaderAnnotationFilterFactory._processExistingReaderTabs();

        // Then monitor for new reader tabs
        ReaderAnnotationFilterFactory._monitorReaderTabs();

        ztoolkit.log("Custom annotation filter button registered");
    }

    /**
     * Process any reader tabs that are already open when plugin starts
     * This handles the case when Zotero restarts with reader tabs already open
     *
     * CRITICAL: When Zotero restarts with open PDFs, the readers load BEFORE our plugin initializes.
     * This means we miss the 'load' events from Notifier. We must actively check for these tabs.
     */
    private static _processExistingReaderTabs() {
        ztoolkit.log(
            "Starting to process existing reader tabs (plugin may have started after readers loaded)",
        );

        // Immediate check - in case readers are already fully loaded
        ReaderAnnotationFilterFactory._checkAndProcessReaders();

        // Delayed checks with increasing intervals to catch readers in various loading states
        // Some readers may still be initializing their iframe/DOM
        const delays = [500, 1500, 3000]; // 0.5s, 1.5s, 3s

        delays.forEach((delay, index) => {
            setTimeout(() => {
                ztoolkit.log(
                    `Retry check ${index + 1}/${delays.length} for existing readers`,
                );
                ReaderAnnotationFilterFactory._checkAndProcessReaders();
            }, delay);
        });
    }

    /**
     * Check for existing readers and start observing them
     */
    private static _checkAndProcessReaders() {
        try {
            // Use Zotero_Tabs to get reader tabs (Zotero 7 API)
            const zoteroTabs = Zotero.getMainWindow()?.Zotero_Tabs;
            if (!zoteroTabs) {
                ztoolkit.log(`⚠️ Zotero_Tabs is not available yet`);
                return;
            }

            // Get all tabs
            const allTabs = zoteroTabs._tabs || [];
            ztoolkit.log(`✓ Found ${allTabs.length} total tabs`);

            // Filter for reader tabs
            const readerTabs = allTabs.filter((tab: any) => {
                return tab.type === "reader" || tab.tab?.dataset?.type === "reader";
            });

            ztoolkit.log(
                `✓ Found ${readerTabs.length} reader tabs out of ${allTabs.length} total`,
            );

            if (readerTabs.length === 0) {
                ztoolkit.log(`  No reader tabs found, skipping`);
                return;
            }

            readerTabs.forEach((tab: any) => {
                const tabID = tab.id || tab.tab?.id;
                if (tabID) {
                    // Check if we're already observing this tab
                    if (!ReaderAnnotationFilterFactory._observerIntervals.has(tabID)) {
                        ztoolkit.log(`  → Starting observer for existing tab: ${tabID}`);
                        ReaderAnnotationFilterFactory._setupReaderObserver(tabID);
                    } else {
                        ztoolkit.log(`  ⊙ Tab ${tabID} already being observed`);
                    }
                } else {
                    ztoolkit.log(`  ⚠️ Tab has no ID:`, tab);
                }
            });
        } catch (error) {
            // Output detailed error information
            ztoolkit.log(`❌ Error checking for existing readers:`);
            ztoolkit.log(`  Error type: ${(error as any)?.constructor?.name}`);
            ztoolkit.log(`  Error message: ${(error as any)?.message}`);
            ztoolkit.log(`  Error stack: ${(error as any)?.stack}`);
            ztoolkit.log(`  Full error:`, error);
        }
    }

    /**
     * Monitor reader tabs and inject button when annotation sidebar is opened
     */
    private static _monitorReaderTabs() {
        // Don't register multiple times
        if (ReaderAnnotationFilterFactory._notifierID) {
            ztoolkit.log("Notifier already registered, skipping");
            return;
        }

        // Watch for new reader tabs being opened
        const callback = {
            notify: async (
                event: string,
                type: string,
                ids: number[] | string[],
                extraData: { [key: string]: any },
            ) => {
                if (type === "tab") {
                    const tabID = String(ids[0]);
                    const tabData = extraData[ids[0]];

                    // Handle both 'select' and 'load' events for reader tabs
                    // 'select' fires when user manually opens a reader
                    // 'load' fires when reader finishes loading (important for startup)
                    if (event === "select" || event === "load") {
                        // Accept reader, reader-loading, and reader-unloaded types
                        // During startup, tabs go through: reader-unloaded -> reader-loading -> loaded
                        if (
                            tabData &&
                            (tabData.type === "reader" ||
                                tabData.type === "reader-loading" ||
                                tabData.type === "reader-unloaded")
                        ) {
                            ztoolkit.log(
                                `[${tabID}] Tab event '${event}' with type '${tabData.type}'`,
                            );

                            // For loading/unloaded states, wait a bit longer
                            const delay = tabData.type === "reader" ? 100 : 500;

                            // Start polling with appropriate delay
                            setTimeout(() => {
                                // Check if already observing to avoid duplicates
                                if (
                                    !ReaderAnnotationFilterFactory._observerIntervals.has(tabID)
                                ) {
                                    ReaderAnnotationFilterFactory._setupReaderObserver(tabID);
                                }
                            }, delay);
                        }
                    } else if (event === "close") {
                        // Clean up observer when tab closes
                        ReaderAnnotationFilterFactory._cleanupObserver(tabID);
                    }
                }
            },
        };

        const notifierID = Zotero.Notifier.registerObserver(callback, ["tab"]);
        ReaderAnnotationFilterFactory._notifierID = notifierID;
        ztoolkit.log(`Notifier registered with ID: ${notifierID}`);
    }

    /**
     * Setup an observer for a specific reader tab
     */
    private static _setupReaderObserver(tabID: string) {
        // Check if already observing
        if (ReaderAnnotationFilterFactory._observerIntervals.has(tabID)) {
            ztoolkit.log(`Already observing tab ${tabID}, skipping duplicate setup`);
            return;
        }

        ztoolkit.log(`Setting up observer for reader tab ${tabID}`);

        // Record start time for timeout detection
        ReaderAnnotationFilterFactory._observerStartTimes.set(tabID, Date.now());

        let pollCount = 0;
        let lastLoggedState = ""; // Track what we last logged to avoid spam

        // Poll for the annotation sidebar and inject button when found
        // Use 500ms interval for responsive checking
        const intervalId = setInterval(() => {
            try {
                pollCount++;

                // Check if we've been polling too long
                const startTime =
                    ReaderAnnotationFilterFactory._observerStartTimes.get(tabID);
                if (
                    startTime &&
                    Date.now() - startTime > ReaderAnnotationFilterFactory._MAX_POLL_TIME
                ) {
                    ztoolkit.log(
                        `[${tabID}] ⏱️ Timeout after ${pollCount} attempts (${ReaderAnnotationFilterFactory._MAX_POLL_TIME / 1000}s), stopping`,
                    );
                    ReaderAnnotationFilterFactory._cleanupObserver(tabID);
                    return;
                }

                const reader = Zotero.Reader.getByTabID(tabID);
                if (!reader) {
                    if (lastLoggedState !== "no-reader" && pollCount <= 5) {
                        ztoolkit.log(
                            `[${tabID}] ⏳ Waiting for reader object (attempt ${pollCount})...`,
                        );
                        lastLoggedState = "no-reader";
                    }
                    return;
                }

                const iframeWindow = reader._iframeWindow;
                if (!iframeWindow) {
                    if (lastLoggedState !== "no-iframe" && pollCount <= 5) {
                        ztoolkit.log(
                            `[${tabID}] ⏳ Waiting for iframe window (attempt ${pollCount})...`,
                        );
                        lastLoggedState = "no-iframe";
                    }
                    return;
                }

                const doc = iframeWindow.document;
                if (!doc) {
                    if (lastLoggedState !== "no-doc" && pollCount <= 5) {
                        ztoolkit.log(
                            `[${tabID}] ⏳ Waiting for document (attempt ${pollCount})...`,
                        );
                        lastLoggedState = "no-doc";
                    }
                    return;
                }

                // Look for the annotation sidebar filter area
                // The selector contains the color/tag filter chips
                const filterContainer = doc.querySelector("#selector");

                if (filterContainer) {
                    ztoolkit.log(
                        `[${tabID}] ✅ #selector found after ${pollCount} attempts (${((pollCount * 500) / 1000).toFixed(1)}s)`,
                    );
                    // Check if we've already added our button
                    if (
                        !filterContainer.querySelector(
                            ".annotation-filter-highlight-button",
                        )
                    ) {
                        ReaderAnnotationFilterFactory._injectButton(
                            doc,
                            filterContainer,
                            reader,
                        );
                        // Stop polling once button is injected
                        ReaderAnnotationFilterFactory._cleanupObserver(tabID);
                    } else {
                        ztoolkit.log(
                            `[${tabID}] ℹ️ Button already exists, stopping observer`,
                        );
                        ReaderAnnotationFilterFactory._cleanupObserver(tabID);
                    }
                } else {
                    if (lastLoggedState !== "no-selector" && pollCount <= 5) {
                        ztoolkit.log(
                            `[${tabID}] ⏳ Waiting for #selector in DOM (attempt ${pollCount})...`,
                        );
                        lastLoggedState = "no-selector";
                    }
                }
            } catch (error) {
                ztoolkit.log(
                    `[${tabID}] Error in observer (attempt ${pollCount}):`,
                    error,
                );
            }
        }, 500) as unknown as number; // Poll every 500ms

        ReaderAnnotationFilterFactory._observerIntervals.set(tabID, intervalId);
        ztoolkit.log(`[${tabID}] Observer interval started`);
    }

    /**
     * Inject the TEST button into the filter container
     */
    private static _injectButton(
        doc: Document,
        filterContainer: Element,
        reader: any,
    ) {
        // Check preference setting
        const showButton = getPref("showTestButton" as any);
        if (!showButton) {
            ztoolkit.log("TEST button is disabled in preferences");
            return;
        }

        // Inject CSS if not already done
        ReaderAnnotationFilterFactory._injectStyles(doc);

        // Create the highlight filter button
        const highlightButton = doc.createElement("button");
        highlightButton.className = "annotation-filter-highlight-button";
        highlightButton.title = getString("test-button-tooltip" as any);

        // Create icon using inline SVG for better compatibility
        highlightButton.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path fill-rule="evenodd" clip-rule="evenodd" 
          d="M2 2H14V14H2V2ZM1 1H2H14H15V2V14V15H14H2H1V14V2V1ZM13 13L8.75 3H7.25L3 13H4.62985L5.90485 10H10.0952L11.3702 13H13ZM8 5.07023L6.32985 9H9.67015L8 5.07023Z" 
          fill="currentColor"/>
      </svg>
    `.trim();

        // Add click handler
        highlightButton.addEventListener("click", () => {
            ReaderAnnotationFilterFactory._handleTestButtonClick(reader);
        });

        // Insert button at the beginning of the filter container
        filterContainer.insertBefore(highlightButton, filterContainer.firstChild);

        ztoolkit.log(`[${reader.tabID}] 🎉 TEST button successfully injected!`);
    }

    /**
     * Inject CSS styles for the custom button
     */
    private static _injectStyles(doc: Document) {
        // Check if styles already injected
        if (doc.getElementById(`${config.addonRef}-reader-filter-styles`)) {
            return;
        }

        const style = doc.createElement("style");
        style.id = `${config.addonRef}-reader-filter-styles`;
        style.textContent = `
      .annotation-filter-highlight-button {
        appearance: none;
        flex-shrink: 0;
        border-radius: 4px;
        margin: 0 4px 4px 0;
        background-color: transparent;
        border: 1px solid var(--material-border20);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 4px;
        width: 28px;
        height: 24px;
        cursor: pointer;
        transition: all 0.15s ease;
        color: var(--fill-secondary);
      }

      .annotation-filter-highlight-button svg {
        display: block;
        width: 16px;
        height: 16px;
      }

      .annotation-filter-highlight-button:hover {
        background-color: var(--fill-quinary);
        border-color: var(--material-border40);
      }

      .annotation-filter-highlight-button:active,
      .annotation-filter-highlight-button.active {
        background-color: var(--accent-blue);
        border-color: var(--accent-blue);
        color: white;
      }

      .annotation-filter-highlight-button:focus-visible {
        outline: 2px solid var(--accent-blue);
        outline-offset: 1px;
      }
    `;

        doc.head?.appendChild(style);
    }

    /**
     * Handle TEST button click
     * @param reader - Reader instance
     */
    private static _handleTestButtonClick(reader: any) {
        new ztoolkit.ProgressWindow(config.addonName)
            .createLine({
                text: getString("test-button-clicked" as any),
                type: "success",
                progress: 100,
            })
            .show();

        ztoolkit.log("TEST filter button clicked in reader:", reader.itemID);
    }

    /**
     * Debug DOM structure to find annotation filter area
     * Only logs once per tab to avoid spam
     */
    private static _debugDOMStructure(doc: Document, tabID: string) {
        // Only log once per tab to avoid spam
        if (ReaderAnnotationFilterFactory._debugLogged.has(tabID)) {
            return;
        }
        ReaderAnnotationFilterFactory._debugLogged.add(tabID);

        ztoolkit.log(
            `\n========== DOM Structure Debug for tab ${tabID} ==========`,
        );

        // Helper function to recursively log DOM structure
        const logElement = (element: Element, depth = 0, maxDepth = 8) => {
            if (depth > maxDepth) return;

            const indent = "  ".repeat(depth);
            const tag = element.tagName.toLowerCase();
            const id = element.id ? `#${element.id}` : "";
            const classes = element.className
                ? `.${String(element.className).split(" ").join(".")}`
                : "";
            const attrs = Array.from(element.attributes)
                .filter((attr) => attr.name !== "class" && attr.name !== "id")
                .map((attr) => `[${attr.name}="${attr.value}"]`)
                .join("");

            ztoolkit.log(`${indent}<${tag}${id}${classes}${attrs}>`);

            // Recursively log children
            Array.from(element.children).forEach((child) => {
                logElement(child, depth + 1, maxDepth);
            });
        };

        // Start from body or a reasonable root
        const body = doc.body;
        if (body) {
            ztoolkit.log("Document body found, analyzing structure...");
            logElement(body);
        } else {
            ztoolkit.log("ERROR: Document body not found!");
        }

        ztoolkit.log(`========== End DOM Debug for tab ${tabID} ==========\n`);
    }

    /**
     * Clean up observer for a specific tab
     */
    private static _cleanupObserver(tabID: string) {
        const intervalId =
            ReaderAnnotationFilterFactory._observerIntervals.get(tabID);
        if (intervalId !== undefined) {
            clearInterval(intervalId);
            ReaderAnnotationFilterFactory._observerIntervals.delete(tabID);
            ztoolkit.log(`Observer cleaned up for reader tab ${tabID}`);
        }

        // Also clean up start time tracking
        ReaderAnnotationFilterFactory._observerStartTimes.delete(tabID);
    }

    /**
     * Unregister the custom filter button
     */
    static unregisterCustomFilterButton() {
        ztoolkit.log("Unregistering custom annotation filter button");

        // Clean up all interval-based observers
        ReaderAnnotationFilterFactory._observerIntervals.forEach(
            (intervalId, tabID) => {
                clearInterval(intervalId);
                ztoolkit.log(`Cleared interval for tab ${tabID}`);
            },
        );
        ReaderAnnotationFilterFactory._observerIntervals.clear();

        // Clear start time tracking
        ReaderAnnotationFilterFactory._observerStartTimes.clear();

        // Unregister Zotero Notifier observer
        if (ReaderAnnotationFilterFactory._notifierID) {
            Zotero.Notifier.unregisterObserver(
                ReaderAnnotationFilterFactory._notifierID,
            );
            ztoolkit.log(
                `Unregistered notifier with ID: ${ReaderAnnotationFilterFactory._notifierID}`,
            );
            ReaderAnnotationFilterFactory._notifierID = null;
        }

        // Clear debug log tracking
        ReaderAnnotationFilterFactory._debugLogged.clear();

        ztoolkit.log("Custom annotation filter button unregistered successfully");
    }
}
