/**
 * Context Menu Manager Module
 * Handles creation and management of custom context menus for tabs.
 */
import * as api from '../apiManager.js';
import * as state from '../stateManager.js';
import { COPY_ICON_SVG, READING_LIST_ICON_SVG, ADD_TO_GROUP_ICON_SVG, renderIcon } from '../icons.js';
import { addToReadingList, isUrlInReadingList } from '../readingListManager.js';
import { isRealHttpUrl } from '../routing/routingLogic.js';
import { promptCreateRuleForTab } from './routingRuleUI.js';
import { promptSnoozeTab } from './archiveRenderer.js';

/**
 * Shows a custom context menu for a tab element.
 * @param {number} x - X coordinate for menu position
 * @param {number} y - Y coordinate for menu position
 * @param {Object} tab - Tab object containing at least { id, url, title }
 * @param {HTMLElement} originElement - The element that triggered the context menu (for focus restoration)
 */
export async function showContextMenu(x, y, tab, originElement) {
    // Remove existing context menus
    const existingMenu = document.querySelector('.custom-context-menu');
    if (existingMenu) {
        existingMenu.remove();
    }

    const menu = document.createElement('div');
    menu.className = 'custom-context-menu';
    menu.setAttribute('role', 'menu');
    menu.tabIndex = -1;

    // Adjust if close to right edge
    if (x + 150 > window.innerWidth) {
        x = window.innerWidth - 160;
    }

    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;

    // --- Copy URL Option ---
    const copyOption = document.createElement('div');
    copyOption.className = 'context-menu-item';
    copyOption.setAttribute('role', 'menuitem');
    copyOption.tabIndex = 0;
    copyOption.innerHTML = `
        ${COPY_ICON_SVG}
        <span>${api.getMessage('copyUrl')}</span>
    `;

    const triggerCopy = async () => {
        try {
            await navigator.clipboard.writeText(tab.url);

            // Show feedback
            copyOption.querySelector('span').textContent = api.getMessage('urlCopied');
            copyOption.style.color = 'var(--accent-color)';

            setTimeout(() => {
                closeMenu();
            }, 800);
        } catch (err) {
            console.error('Failed to copy: ', err);
            closeMenu();
        }
    };

    copyOption.addEventListener('click', async (e) => {
        e.stopPropagation();
        await triggerCopy();
    });

    copyOption.addEventListener('keydown', async (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            await triggerCopy();
        } else if (e.key === 'Escape' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            closeMenu();
        }
    });

    menu.appendChild(copyOption);

    // --- Add to Reading List Option ---
    const readingListOption = document.createElement('div');
    readingListOption.className = 'context-menu-item';
    readingListOption.setAttribute('role', 'menuitem');
    readingListOption.tabIndex = 0;

    // Check if Reading List API is available and URL is valid (not chrome:// pages)
    const isValidUrl = tab.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://');
    const isReadingListAvailable = typeof chrome.readingList !== 'undefined';

    if (isReadingListAvailable && isValidUrl) {
        // Check if URL already exists in reading list
        const alreadyExists = await isUrlInReadingList(tab.url);

        if (alreadyExists) {
            readingListOption.classList.add('disabled');
            readingListOption.setAttribute('aria-disabled', 'true');
            readingListOption.innerHTML = `
                ${READING_LIST_ICON_SVG}
                <span>${api.getMessage('alreadyInReadingList')}</span>
            `;
        } else {
            readingListOption.innerHTML = `
                ${READING_LIST_ICON_SVG}
                <span>${api.getMessage('addToReadingList')}</span>
            `;

            const triggerAddToReadingList = async () => {
                try {
                    await addToReadingList(tab.url, tab.title || tab.url);

                    // Show feedback with fade-in animation
                    readingListOption.classList.add('success');
                    readingListOption.querySelector('span').textContent = api.getMessage('alreadyInReadingList');

                    setTimeout(() => {
                        closeMenu();
                    }, 1000);
                } catch (err) {
                    console.error('Failed to add to reading list: ', err);
                    closeMenu();
                }
            };

            readingListOption.addEventListener('click', async (e) => {
                e.stopPropagation();
                await triggerAddToReadingList();
            });

            readingListOption.addEventListener('keydown', async (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    await triggerAddToReadingList();
                } else if (e.key === 'Escape' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeMenu();
                }
            });
        }

        menu.appendChild(readingListOption);
    }

    // --- Always Group This Site Option (BASE-022 routing rule) ---
    // Hidden where the browser cannot create tab groups (ISSUE-257).
    if (isRealHttpUrl(tab.url) && state.isTabGroupingAvailable()) {
        const routingOption = document.createElement('div');
        routingOption.className = 'context-menu-item';
        routingOption.setAttribute('role', 'menuitem');
        routingOption.tabIndex = 0;
        routingOption.innerHTML = `
            ${ADD_TO_GROUP_ICON_SVG}
            <span>${api.getMessage('ctxAlwaysGroupSite') || 'Always group this site…'}</span>
        `;

        const triggerCreateRule = () => {
            // The dialog takes over the interaction — close the menu first.
            closeMenu();
            promptCreateRuleForTab(tab).catch(err =>
                console.warn('[routing] create-rule flow failed', err));
        };

        routingOption.addEventListener('click', (e) => {
            e.stopPropagation();
            triggerCreateRule();
        });
        routingOption.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                triggerCreateRule();
            } else if (e.key === 'Escape' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                closeMenu();
            }
        });

        menu.appendChild(routingOption);
    }

    // --- Snooze Option (BASE-024 lifecycle) ---
    if (isRealHttpUrl(tab.url)) {
        const snoozeOption = document.createElement('div');
        snoozeOption.className = 'context-menu-item';
        snoozeOption.setAttribute('role', 'menuitem');
        snoozeOption.tabIndex = 0;
        snoozeOption.innerHTML = `
            ${renderIcon('schedule', { size: 16 })}
            <span>${api.getMessage('ctxSnoozeTab') || 'Snooze this tab…'}</span>
        `;

        const triggerSnooze = () => {
            closeMenu(); // the dialog takes over
            promptSnoozeTab(tab).catch(err =>
                console.warn('[lifecycle] snooze flow failed', err));
        };

        snoozeOption.addEventListener('click', (e) => {
            e.stopPropagation();
            triggerSnooze();
        });
        snoozeOption.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                triggerSnooze();
            } else if (e.key === 'Escape' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                closeMenu();
            }
        });

        menu.appendChild(snoozeOption);
    }

    // --- Cross-Window Single-Tab Move Option (BASE-031 FR-3.03) ---
    try {
        // Query lightweight window headers (`populate: false`) so opening a right-click
        // menu never serializes tab arrays across all windows (PR #266 review #6b).
        const [currentWin, allWins] = await Promise.all([
            api.getCurrentWindow().catch(() => null),
            api.getAllWindows().catch(() => []),
        ]);
        if (currentWin && Array.isArray(allWins)) {
            const tabWinId = typeof tab.windowId === 'number' ? tab.windowId : currentWin.id;
            const sameIncognito = tab.incognito === undefined
                || Boolean(tab.incognito) === Boolean(currentWin.incognito);

            if (tabWinId !== currentWin.id && sameIncognito) {
                const pullOption = document.createElement('div');
                pullOption.className = 'context-menu-item';
                pullOption.setAttribute('role', 'menuitem');
                pullOption.tabIndex = 0;
                pullOption.innerHTML = `
                    ${renderIcon('call_merge', { size: 16 })}
                    <span></span>
                `;
                pullOption.querySelector('span').textContent =
                    api.getMessage('ctxMoveTabToCurrentWindow') || 'Move to current window';

                const triggerPull = async () => {
                    closeMenu();
                    try {
                        await api.moveTabs(tab.id, { windowId: currentWin.id, index: -1 });
                        await api.updateTab(tab.id, { active: true });
                    } catch (err) {
                        console.warn('[contextMenu] pull tab failed', err);
                    }
                };
                pullOption.addEventListener('click', (e) => {
                    e.stopPropagation();
                    triggerPull();
                });
                pullOption.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        triggerPull();
                    } else if (e.key === 'Escape' || e.key === ' ') {
                        e.preventDefault();
                        e.stopPropagation();
                        closeMenu();
                    }
                });
                menu.appendChild(pullOption);
            } else if (tabWinId === currentWin.id) {
                const candidateWins = allWins.filter(w =>
                    w
                    && w.id !== currentWin.id
                    && w.type === 'normal'
                    && Boolean(w.incognito) === Boolean(currentWin.incognito)
                );
                if (candidateWins.length > 0) {
                    const moveOption = document.createElement('div');
                    moveOption.className = 'context-menu-item';
                    moveOption.setAttribute('role', 'menuitem');
                    moveOption.tabIndex = 0;
                    moveOption.innerHTML = `
                        ${renderIcon('open_in_new', { size: 16 })}
                        <span></span>
                    `;
                    moveOption.querySelector('span').textContent =
                        api.getMessage('ctxMoveTabToOtherWindow') || 'Move to another window…';

                    const triggerMove = async () => {
                        closeMenu();
                        const { moveSingleTabToWindowFlow } = await import('./pinnedWindowBar.js');
                        await moveSingleTabToWindowFlow(tab, candidateWins);
                    };
                    moveOption.addEventListener('click', (e) => {
                        e.stopPropagation();
                        triggerMove();
                    });
                    moveOption.addEventListener('keydown', (e) => {
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            e.stopPropagation();
                            triggerMove();
                        } else if (e.key === 'Escape' || e.key === ' ') {
                            e.preventDefault();
                            e.stopPropagation();
                            closeMenu();
                        }
                    });
                    menu.appendChild(moveOption);
                }
            }
        }
    } catch (err) {
        console.warn('[contextMenu] cross-window option failed', err);
    }

    document.body.appendChild(menu);

    // Focus the first item
    copyOption.focus();

    // Close menu and restore focus
    function closeMenu() {
        menu.remove();
        document.removeEventListener('click', closeMenu);
        document.removeEventListener('contextmenu', handleContextMenuClose);
        // Restore focus to the original element
        if (originElement) {
            originElement.focus();
        }
    }

    function handleContextMenuClose(e) {
        if (!menu.contains(e.target)) {
            closeMenu();
        }
    }

    // Use setTimeout to avoid immediate trigger
    setTimeout(() => {
        document.addEventListener('click', closeMenu);
        document.addEventListener('contextmenu', handleContextMenuClose);
    }, 0);
}

/**
 * Binds a context menu to an element.
 * @param {HTMLElement} element - The element to bind the context menu to
 * @param {Object} tab - Tab object containing at least { id, url, title }
 */
export function bindContextMenu(element, tab) {
    element.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, tab, element);
    });
}
