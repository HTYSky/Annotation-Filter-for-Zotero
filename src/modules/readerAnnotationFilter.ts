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
          // Check if we've already added our buttons
          if (!filterContainer.querySelector(".annotation-filter-button")) {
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
   * Inject annotation filter buttons into the filter container
   */
  private static _injectButton(
    doc: Document,
    filterContainer: Element,
    reader: any,
  ) {
    // Check preference setting
    const showButton = getPref("showTestButton" as any);
    if (!showButton) {
      ztoolkit.log("Annotation filter buttons are disabled in preferences");
      return;
    }

    // Inject CSS if not already done
    ReaderAnnotationFilterFactory._injectStyles(doc);

    // Define all annotation type buttons
    const buttons = [
      {
        type: "highlight",
        title: "筛选高亮注释",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path fill-rule="evenodd" clip-rule="evenodd" 
            d="M2 2H14V14H2V2ZM1 1H2H14H15V2V14V15H14H2H1V14V2V1ZM13 13L8.75 3H7.25L3 13H4.62985L5.90485 10H10.0952L11.3702 13H13ZM8 5.07023L6.32985 9H9.67015L8 5.07023Z" 
            fill="currentColor"/>
        </svg>`,
      },
      {
        type: "underline",
        title: "筛选下划线注释",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path fill-rule="evenodd" clip-rule="evenodd" 
            d="M13 13L8.75 3H7.25L3 13H4.62985L5.90485 10H10.0952L11.3702 13H13ZM8 5.07023L6.32985 9H9.67015L8 5.07023ZM15 15V14H1V15H15Z" 
            fill="currentColor"/>
        </svg>`,
      },
      {
        type: "note",
        title: "筛选笔记注释",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M7.5 14.5H14.5V1.5H1.5V8.5M7.5 14.5L1.5 8.5M7.5 14.5V8.5H1.5" 
            stroke="currentColor"/>
        </svg>`,
      },
      {
        type: "text",
        title: "筛选文字注释",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path fill-rule="evenodd" clip-rule="evenodd" 
            d="M13 1.5H3V3H7.24997V14H8.74997V3H13V1.5Z" 
            fill="currentColor"/>
        </svg>`,
      },
      {
        type: "area",
        title: "筛选区域注释",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path fill-rule="evenodd" clip-rule="evenodd" 
            d="M10.0001 1H6.00015V2H10.0001V1ZM12.0001 4H4.00015V12H12.0001V4ZM3.00015 3V13H13.0001V3H3.00015ZM14.0001 14V12H15V15H12V14H14.0001ZM15.0001 6H14.0001V10H15.0001V6ZM1.0001 6H2.0001V10H1.0001V6ZM6.0001 14H10.0001V15H6.0001V14ZM12.0002 2L14.0003 2.00001L14.0002 4H15.0002V1H12.0002V2ZM2.0001 2.00001V4.00001H1.0001L1.0001 1.00001L4.0001 1.00001V2L2.0001 2.00001ZM4 14L2.00015 14L2.00015 12H1L1 15L4 15V14Z" 
            fill="currentColor"/>
        </svg>`,
      },
      {
        type: "ink",
        title: "筛选绘图注释",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <g clip-path="url(#clip0)">
            <path fill-rule="evenodd" clip-rule="evenodd" 
              d="M12.2379 1.96038C7.35382 -0.685304 3.87074 -0.185451 2.14056 1.6023C1.09277 2.68497 0.770104 4.18435 1.20189 5.49993C0.859503 5.9151 0.586015 6.39922 0.406392 6.94321C-0.251619 8.93602 0.392748 11.5506 3.14369 14.3518L3.55138 13.3325C1.22808 10.8298 0.880354 8.69716 1.35597 7.25675C1.44524 6.98637 1.56492 6.73451 1.70984 6.50322C2.01734 6.9348 2.42776 7.31991 2.94254 7.62876C5.08604 8.91477 7.00043 8.47453 7.78686 7.27398C8.17397 6.68302 8.24618 5.93402 7.87663 5.2695C7.51213 4.61407 6.76938 4.12858 5.69987 3.91011C4.4187 3.64842 3.08109 3.95856 2.04205 4.71173C1.9233 3.869 2.19892 2.97994 2.85915 2.29774C4.12914 0.98549 7.04616 0.285329 11.7616 2.83966L12.2379 1.96038ZM3.45701 6.77126C2.98486 6.48799 2.62971 6.12157 2.39003 5.71152C3.22891 4.98627 4.3888 4.66296 5.49973 4.88988C6.38853 5.07143 6.82496 5.43594 7.00268 5.75551C7.17534 6.06599 7.1528 6.41698 6.95036 6.72602C6.55769 7.32546 5.31375 7.88522 3.45701 6.77126ZM13.2929 4C13.6834 3.60948 14.3166 3.60948 14.7071 4L15.5 4.79289C15.8905 5.18342 15.8905 5.81658 15.5 6.20711L7.42612 14.281C7.33036 14.3767 7.21615 14.4521 7.09041 14.5024L4.6857 15.4642L3.60247 15.8975L4.03576 14.8143L4.99765 12.4096C5.04794 12.2839 5.12325 12.1696 5.21902 12.0739L13.2929 4ZM12.5 6.20715L5.92612 12.781L5.39753 14.1025L6.71902 13.5739L13.2929 7.00004L12.5 6.20715ZM13.2071 5.50004L14 6.29293L14.7929 5.5L14 4.70711L13.2071 5.50004Z" 
              fill="currentColor"/>
          </g>
          <defs>
            <clipPath id="clip0">
              <rect width="16" height="16" fill="white"/>
            </clipPath>
          </defs>
        </svg>`,
      },
    ];

    // Create and insert all buttons in reverse order
    // (because we use insertBefore with firstChild, which inserts at the beginning)
    // Reverse to get: highlight, underline, note, text, area, ink (left to right)
    buttons.reverse().forEach((buttonConfig) => {
      const button = doc.createElement("button");
      button.className = `annotation-filter-button annotation-filter-${buttonConfig.type}`;
      button.title = buttonConfig.title;
      button.dataset.annotationType = buttonConfig.type;
      button.innerHTML = buttonConfig.svg.trim();

      // Add click handler
      button.addEventListener("click", () => {
        ReaderAnnotationFilterFactory._handleButtonClick(
          reader,
          buttonConfig.type,
          button,
        );
      });

      // Insert button at the beginning of the filter container
      filterContainer.insertBefore(button, filterContainer.firstChild);
    });

    ztoolkit.log(
      `[${reader.tabID}] 🎉 ${buttons.length} annotation filter buttons successfully injected!`,
    );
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
      .annotation-filter-button {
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

      .annotation-filter-button svg {
        display: block;
        width: 16px;
        height: 16px;
      }

      .annotation-filter-button:hover {
        background-color: var(--fill-quinary);
        border-color: var(--material-border40);
      }

      .annotation-filter-button:active,
      .annotation-filter-button.active {
        background-color: var(--accent-blue);
        border-color: var(--accent-blue);
        color: white;
      }

      .annotation-filter-button:focus-visible {
        outline: 2px solid var(--accent-blue);
        outline-offset: 1px;
      }
    `;

    doc.head?.appendChild(style);
  }

  /**
   * Handle annotation filter button click
   * @param reader - Reader instance
   * @param annotationType - Type of annotation (highlight, underline, note, text, area, ink)
   * @param button - The button element that was clicked
   */
  private static _handleButtonClick(
    reader: any,
    annotationType: string,
    button: HTMLButtonElement,
  ) {
    // Toggle button active state
    button.classList.toggle("active");

    const isActive = button.classList.contains("active");
    const actionText = isActive
      ? `已启用筛选：${ReaderAnnotationFilterFactory._getAnnotationTypeLabel(annotationType)}`
      : `已禁用筛选：${ReaderAnnotationFilterFactory._getAnnotationTypeLabel(annotationType)}`;

    new ztoolkit.ProgressWindow(config.addonName)
      .createLine({
        text: actionText,
        type: "success",
        progress: 100,
      })
      .show();

    ztoolkit.log(
      `Annotation filter button clicked: ${annotationType}, active: ${isActive}, reader:`,
      reader.itemID,
    );

    // Apply filter
    ReaderAnnotationFilterFactory._applyAnnotationFilter(reader);
  }

  /**
   * Get human-readable label for annotation type
   */
  private static _getAnnotationTypeLabel(type: string): string {
    const labels: { [key: string]: string } = {
      highlight: "高亮文本",
      underline: "下划线文本",
      note: "笔记注释",
      text: "文字注释",
      area: "区域注释",
      ink: "绘图注释",
    };
    return labels[type] || type;
  }

  /**
   * Apply annotation filter based on active buttons
   * @param reader - Reader instance
   */
  private static _applyAnnotationFilter(reader: any) {
    try {
      const doc = reader._iframeWindow?.document;
      if (!doc) {
        ztoolkit.log("Cannot access reader document for filtering");
        return;
      }

      // Find filter container to get active filters
      const filterContainer = doc.querySelector("#selector");
      if (!filterContainer) {
        ztoolkit.log("Filter container not found");
        return;
      }

      // Get all active filter buttons
      const activeButtons = filterContainer.querySelectorAll(
        ".annotation-filter-button.active",
      );
      const activeTypes = Array.from(activeButtons).map(
        (btn) => (btn as HTMLElement).dataset.annotationType,
      );

      ztoolkit.log(
        `Active filters: ${activeTypes.length > 0 ? activeTypes.join(", ") : "none"}`,
      );

      // Find all annotation elements in the sidebar
      const annotationElements =
        doc.querySelectorAll(".annotation[data-sidebar-annotation-id]");

      ztoolkit.log(`Found ${annotationElements.length} annotation elements`);

      // DEBUG: Check first annotation to understand structure
      if (annotationElements.length > 0) {
        const firstElement = annotationElements[0];
        const annotationId = firstElement.getAttribute(
          "data-sidebar-annotation-id",
        );
        ztoolkit.log(`DEBUG: First annotation ID: ${annotationId}`);

        // Get all annotations
        const allAnnotations = reader._item.getAnnotations();
        ztoolkit.log(`DEBUG: Total annotations from getAnnotations(): ${allAnnotations.length}`);

        if (allAnnotations.length > 0) {
          const firstAnn = allAnnotations[0];
          ztoolkit.log(`DEBUG: First annotation object:`, firstAnn);
          ztoolkit.log(`DEBUG: First annotation key: ${firstAnn.key}`);
          ztoolkit.log(`DEBUG: First annotation type: ${firstAnn.annotationType}`);
          ztoolkit.log(`DEBUG: Available properties:`, Object.keys(firstAnn));
        }
      }

      // If no filters active, show all
      if (activeTypes.length === 0) {
        annotationElements.forEach((element: Element) => {
          (element as HTMLElement).style.display = "";
        });
        ztoolkit.log("No filters active, showing all annotations");
        return;
      }

      // Map annotation types to Zotero's annotation type string values
      // Zotero uses string types, not numbers!
      const typeMapping: { [key: string]: string[] } = {
        highlight: ["highlight"],
        note: ["note"],
        underline: ["underline"],
        area: ["image"],
        ink: ["ink"],
        text: ["text"], // Text annotations might be separate or note type
      };

      // Get active annotation type strings
      const activeAnnotationTypes = activeTypes
        .flatMap((type) => typeMapping[type || ""] || [])
        .filter((v, i, arr) => arr.indexOf(v) === i); // Remove duplicates

      ztoolkit.log(`Active annotation type strings: ${activeAnnotationTypes.join(", ")}`);

      let visibleCount = 0;
      let hiddenCount = 0;

      // Get all annotations once
      const allAnnotations = reader._item.getAnnotations();
      const annotationMap = new Map(
        allAnnotations.map((ann: any) => [ann.key, ann]),
      );

      annotationElements.forEach((element: Element) => {
        const annotationId = element.getAttribute(
          "data-sidebar-annotation-id",
        );
        if (!annotationId) {
          ztoolkit.log(`DEBUG: Element without annotation ID found`);
          return;
        }

        // Get annotation object from map
        const annotation = annotationMap.get(annotationId);

        if (!annotation) {
          ztoolkit.log(`DEBUG: No annotation found for ID: ${annotationId}`);
          // Show by default if annotation not found
          (element as HTMLElement).style.display = "";
          visibleCount++;
          return;
        }

        const annotationType = (annotation as any).annotationType;
        ztoolkit.log(`DEBUG: Annotation ${annotationId} has type: ${annotationType}`);

        // Show if annotation type matches active filters
        if (activeAnnotationTypes.includes(annotationType)) {
          (element as HTMLElement).style.display = "";
          visibleCount++;
        } else {
          (element as HTMLElement).style.display = "none";
          hiddenCount++;
        }
      });

      ztoolkit.log(
        `Filter applied: ${visibleCount} visible, ${hiddenCount} hidden`,
      );
    } catch (error) {
      ztoolkit.log("Error applying annotation filter:", error);
    }
  }  /**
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
