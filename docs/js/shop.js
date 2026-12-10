// docs/js/shop.js
let fetchedProducts = []; // Products loaded from PostgreSQL API
let fetchedBrands = [];   // [{ name, filterValue, key, origin }]
let showAllBrands = false;
let brandSearchQuery = "";
const TOP_MARQUE_LIMIT = 5;
const INLINE_SEARCH_THRESHOLD = 8;
const POPULAR_MARQUE_KEYS = ["porsche", "ferrari", "mclaren", "amg", "bmw"];
const ORIGIN_GROUP_ORDER = ["German", "Italian", "British", "Japanese", "American", "Other"];
const collapsedOriginGroups = new Set();

let lastBrandCounts = {};
let lastTotalScopedCount = 0;
let lastFeaturedCount = 0;

// Unified filter state (multi-select OR brands + Featured + Sort + Top-Navbar Search)
const shopFilters = {
  brands: new Set(),
  featuredOnly: false,
  sort: "default",
  search: ""
};

function safeEscape(str) {
  if (typeof window.escapeHtml === "function") return window.escapeHtml(str);
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getBrandDisplayName(filterKey) {
  const cleanKey = (filterKey || "").trim().toLowerCase();
  const match = fetchedBrands.find((b) => b.key === cleanKey);
  return match ? match.name : filterKey;
}

const ORIGIN_KEYWORDS = {
  German: [
    "porsche", "bmw", "amg", "mercedes", "audi", "volkswagen", "vw",
    "ruf", "brabus", "alpina", "opel", "maybach", "smart", "apollo",
    "gumpert", "mansory", "techart", "abt"
  ],
  Italian: [
    "ferrari", "lamborghini", "pagani", "maserati", "alfa romeo", "alfa",
    "lancia", "fiat", "abarth", "dallara", "pininfarina", "de tomaso", "detomaso"
  ],
  British: [
    "mclaren", "aston martin", "aston", "bentley", "rolls-royce", "rolls royce",
    "rolls", "lotus", "jaguar", "land rover", "range rover", "mini", "tvr",
    "caterham", "morgan", "ariel", "noble", "gordon murray", "bac", "vauxhall", "mg"
  ],
  Japanese: [
    "nissan", "nismo", "toyota", "gazoo", "lexus", "honda", "acura",
    "mazda", "subaru", "sti", "mitsubishi", "evo", "suzuki", "infiniti",
    "datsun", "daihatsu", "isuzu"
  ],
  American: [
    "ford", "shelby", "mustang", "chevrolet", "chevy", "corvette", "camaro",
    "dodge", "srt", "viper", "jeep", "cadillac", "gmc", "chrysler",
    "pontiac", "buick", "tesla", "rivian", "lucid", "hennessey",
    "saleen", "ssc", "czinger", "hummer", "lincoln", "ram", "plymouth"
  ]
};

function classifyMarqueOrigin(brand) {
  const combined = `${brand.filterValue || ""} ${brand.name || ""}`.toLowerCase();
  for (const origin of ["German", "Italian", "British", "Japanese", "American"]) {
    const keywords = ORIGIN_KEYWORDS[origin];
    for (const kw of keywords) {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(combined)) {
        return origin;
      }
    }
  }
  return "Other";
}

function partitionBrands(brandCounts) {
  const topBrands = [];
  const pickedKeys = new Set();

  // 1. Prioritize canonical Top 5 popular marques in order
  POPULAR_MARQUE_KEYS.forEach((popKey) => {
    if (topBrands.length >= TOP_MARQUE_LIMIT) return;
    const match = fetchedBrands.find(
      (b) =>
        !pickedKeys.has(b.key) &&
        (b.key === popKey ||
          (popKey === "amg" && (b.name || "").toLowerCase().includes("amg")))
    );
    if (match) {
      topBrands.push(match);
      pickedKeys.add(match.key);
    }
  });

  // 2. If fewer than 5 canonical marques exist, fill remaining Top 5 slots by product count
  if (topBrands.length < TOP_MARQUE_LIMIT) {
    const candidates = fetchedBrands
      .filter((b) => !pickedKeys.has(b.key))
      .sort((a, b) => (brandCounts[b.key] || 0) - (brandCounts[a.key] || 0));

    for (const candidate of candidates) {
      if (topBrands.length >= TOP_MARQUE_LIMIT) break;
      topBrands.push(candidate);
      pickedKeys.add(candidate.key);
    }
  }

  const remainingBrands = fetchedBrands.filter((b) => !pickedKeys.has(b.key));
  return { topBrands, remainingBrands };
}

function matchesMarqueQuery(brand, query) {
  if (!query) return true;
  return (
    (brand.name || "").toLowerCase().includes(query) ||
    (brand.key || "").includes(query) ||
    (brand.origin || "").toLowerCase().includes(query)
  );
}

function buildBrandCheckboxHtml(brand, count, isSelected, extraClass = "") {
  const isEmpty = count === 0 && !isSelected;
  const classes = [
    extraClass,
    isEmpty ? "is-empty" : "",
    isSelected ? "active" : ""
  ]
    .filter(Boolean)
    .join(" ");

  return `
    <li data-brand="${safeEscape(brand.filterValue)}" class="${classes}">
      <label class="brand-checkbox-label">
        <input type="checkbox" class="brand-checkbox" value="${safeEscape(brand.filterValue)}"${isSelected ? " checked" : ""}${isEmpty ? " disabled" : ""} />
        <span class="custom-check" aria-hidden="true"></span>
        <span class="brand-name">${safeEscape(brand.name)}</span>
        <span class="brand-count">(${count})</span>
      </label>
    </li>
  `;
}

// 1. Fetch products from the Database
async function loadProducts() {
  try {
    const response = await fetch("/api/products");
    const products = await response.json();

    const featuredItem = Array.isArray(products) ? products.find((p) => p.isFeatured === true) : null;
    const featuredContainer = document.querySelector(".featured");

    if (featuredContainer) {
      if (featuredItem) {
        featuredContainer.style.display = "";
        featuredContainer.innerHTML = `
          <h4>🌟 Featured</h4>
          <a href="product_detail.html?id=${featuredItem.id}">
            <img src="${safeEscape(featuredItem.image)}" alt="${safeEscape(featuredItem.name)}" />
          </a>
          <p><strong>${safeEscape(featuredItem.name)}</strong></p>
          <p class="price">
            <span class="old-price">LE ${(parseFloat(featuredItem.price) + 200).toFixed(2)}</span>
            <span class="new-price">LE ${parseFloat(featuredItem.price).toFixed(2)}</span>
          </p>
          <button class="btn-add" onclick="window.location.href='product_detail.html?id=${featuredItem.id}'">
            View Details
          </button>
        `;
      } else {
        featuredContainer.style.display = "none";
      }
    }

    const grid = document.getElementById("productGrid");
    if (!grid) return;

    grid.innerHTML = "";
    fetchedProducts = Array.isArray(products) ? products : [];

    // Apply URL pre-selections before initial render
    handleUrlParams();
    applyShopFilters(false);
  } catch (err) {
    console.error("❌ Showroom Load Failed:", err);
  }
}

// 2. Sidebar Brand Loader
async function loadBrandsSidebar() {
  const filterList = document.getElementById("brandFilter");
  if (!filterList) return;

  try {
    const response = await fetch("/api/brands");
    const brands = await response.json();

    fetchedBrands = (Array.isArray(brands) ? brands : []).map((b) => {
      const normalized = {
        name: b.name,
        filterValue: b.filterValue,
        key: (b.filterValue || "").trim().toLowerCase()
      };
      normalized.origin = classifyMarqueOrigin(normalized);
      return normalized;
    });
  } catch (err) {
    console.error("Brand Load Error:", err);
  }
}

// 3. URL Brand Pre-Selection (supports single or comma-separated multi-select)
function handleUrlParams() {
  const urlParams = new URLSearchParams(window.location.search);
  const brandParam = urlParams.get("brand");
  const featuredParam = urlParams.get("featured");

  shopFilters.brands.clear();
  if (brandParam && brandParam.trim().toLowerCase() !== "all") {
    brandParam.split(",").forEach((raw) => {
      const clean = raw.trim().toLowerCase();
      if (clean && clean !== "all") {
        shopFilters.brands.add(clean);
      }
    });
  }

  if (featuredParam === "1" || featuredParam === "true") {
    shopFilters.featuredOnly = true;
    const toggle = document.getElementById("featuredOnlyToggle");
    if (toggle) toggle.checked = true;
  }
}

function syncUrlWithFilters() {
  try {
    const url = new URL(window.location.href);
    if (shopFilters.brands.size > 0) {
      url.searchParams.set("brand", Array.from(shopFilters.brands).join(","));
    } else {
      url.searchParams.delete("brand");
    }

    if (shopFilters.featuredOnly) {
      url.searchParams.set("featured", "1");
    } else {
      url.searchParams.delete("featured");
    }

    window.history.replaceState({}, document.title, url.pathname + url.search);
  } catch (e) {}
}

// 4. Unified Pipeline: Counts + Filter + Sort + Render + Chips + Drawer State
function applyShopFilters(shouldSyncUrl = true) {
  // 4a. Compute live brand counts scoped by active Featured + Search filters
  const brandCounts = {};
  let totalScopedCount = 0;

  fetchedProducts.forEach((p) => {
    if (shopFilters.featuredOnly && !p.isFeatured) return;
    if (shopFilters.search) {
      const q = shopFilters.search;
      const matchName = (p.name || "").toLowerCase().includes(q);
      const matchCat = (p.category || "").toLowerCase().includes(q);
      if (!matchName && !matchCat) return;
    }
    totalScopedCount++;
    const key = (p.category || "").trim().toLowerCase();
    if (key) brandCounts[key] = (brandCounts[key] || 0) + 1;
  });

  // 4b. Compute live Featured count scoped by active Brands + Search filters
  let featuredCount = 0;
  fetchedProducts.forEach((p) => {
    if (!p.isFeatured) return;
    if (shopFilters.brands.size > 0 && !shopFilters.brands.has((p.category || "").trim().toLowerCase())) return;
    if (shopFilters.search) {
      const q = shopFilters.search;
      const matchName = (p.name || "").toLowerCase().includes(q);
      const matchCat = (p.category || "").toLowerCase().includes(q);
      if (!matchName && !matchCat) return;
    }
    featuredCount++;
  });

  lastBrandCounts = brandCounts;
  lastTotalScopedCount = totalScopedCount;
  lastFeaturedCount = featuredCount;

  // 4c. Apply all active filters (OR logic across selected brands)
  let results = [...fetchedProducts];

  if (shopFilters.brands.size > 0) {
    results = results.filter((p) => shopFilters.brands.has((p.category || "").trim().toLowerCase()));
  }

  if (shopFilters.featuredOnly) {
    results = results.filter((p) => p.isFeatured === true);
  }

  if (shopFilters.search) {
    const q = shopFilters.search;
    results = results.filter((p) =>
      (p.name || "").toLowerCase().includes(q) ||
      (p.category || "").toLowerCase().includes(q)
    );
  }

  // 4d. Sort results
  const criteria = shopFilters.sort;
  if (criteria === "low-high") results.sort((a, b) => a.price - b.price);
  if (criteria === "high-low") results.sort((a, b) => b.price - a.price);
  if (criteria === "a-z") results.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  if (criteria === "z-a") results.sort((a, b) => (b.name || "").localeCompare(a.name || ""));

  // 4e. Sync UI
  renderGrid(results);
  updateBrandSidebarUI(brandCounts, totalScopedCount, featuredCount);
  updateResultsHeading(results.length);
  renderActiveFilterChips();
  updateDrawerCounters(results.length);
  if (shouldSyncUrl) syncUrlWithFilters();
}

function updateBrandSidebarUI(brandCounts, totalScopedCount, featuredCount) {
  const filterList = document.getElementById("brandFilter");
  const toggleBtn = document.getElementById("toggleMoreBrandsBtn");
  const featuredCountEl = document.getElementById("featuredFilterCount");
  const featuredInput = document.getElementById("featuredOnlyToggle");
  const marqueFilterWrap = document.getElementById("marqueFilterWrap");
  const clearMarqueBtn = document.getElementById("clearMarqueFilterBtn");

  if (featuredCountEl) featuredCountEl.textContent = `(${featuredCount})`;
  if (featuredInput) featuredInput.checked = shopFilters.featuredOnly;

  // Conditional Inline Marque Filter: hidden unless expanded AND > 8 total brands
  const shouldShowInlineFilter = showAllBrands && fetchedBrands.length > INLINE_SEARCH_THRESHOLD;
  if (marqueFilterWrap) {
    marqueFilterWrap.style.display = shouldShowInlineFilter ? "block" : "none";
  }
  if (clearMarqueBtn) {
    clearMarqueBtn.style.display = shouldShowInlineFilter && brandSearchQuery ? "inline-flex" : "none";
  }

  if (!filterList) return;

  const { topBrands, remainingBrands } = partitionBrands(brandCounts);
  const query = shouldShowInlineFilter ? brandSearchQuery : "";
  const isAllActive = shopFilters.brands.size === 0;

  let htmlParts = [];

  // 1. Always keep "All Marques" reset row at the very top
  htmlParts.push(`
    <li data-brand="all" class="brand-option-all${isAllActive ? " active" : ""}">
      <label class="brand-checkbox-label">
        <input type="checkbox" class="brand-checkbox" value="all"${isAllActive ? " checked" : ""} />
        <span class="custom-check" aria-hidden="true"></span>
        <span class="brand-name">All Marques</span>
        <span class="brand-count" id="brandAllCount">(${totalScopedCount})</span>
      </label>
    </li>
  `);

  // 2. Pin active selected brands at the top above a subtle divider (never duplicated below)
  const pinnedBrands = [];
  shopFilters.brands.forEach((selectedKey) => {
    const known = fetchedBrands.find((b) => b.key === selectedKey);
    if (known) {
      pinnedBrands.push(known);
    } else {
      pinnedBrands.push({
        name: selectedKey,
        filterValue: selectedKey,
        key: selectedKey,
        origin: "Other"
      });
    }
  });

  if (pinnedBrands.length > 0) {
    htmlParts.push(`<li class="brand-pinned-header">Selected</li>`);
    pinnedBrands.forEach((brand) => {
      const count = brandCounts[brand.key] || 0;
      htmlParts.push(buildBrandCheckboxHtml(brand, count, true, "is-pinned"));
    });
    htmlParts.push(`<li class="brand-section-divider" aria-hidden="true"></li>`);
  }

  // 3. Unselected Top 5 Popular Marques
  const visibleTopBrands = topBrands.filter(
    (b) => !shopFilters.brands.has(b.key) && matchesMarqueQuery(b, query)
  );
  visibleTopBrands.forEach((brand) => {
    const count = brandCounts[brand.key] || 0;
    htmlParts.push(buildBrandCheckboxHtml(brand, count, false));
  });

  // 4. Expanded Collapsible Origin Sub-Groups for remaining marques
  let expandedMatchCount = 0;
  if (showAllBrands && remainingBrands.length > 0) {
    const grouped = {};
    ORIGIN_GROUP_ORDER.forEach((origin) => {
      grouped[origin] = [];
    });

    remainingBrands.forEach((brand) => {
      if (shopFilters.brands.has(brand.key)) return;
      if (!matchesMarqueQuery(brand, query)) return;
      const groupName = ORIGIN_GROUP_ORDER.includes(brand.origin) ? brand.origin : "Other";
      grouped[groupName].push(brand);
      expandedMatchCount++;
    });

    if (expandedMatchCount > 0 && visibleTopBrands.length > 0) {
      htmlParts.push(`<li class="brand-section-divider" aria-hidden="true"></li>`);
    }

    ORIGIN_GROUP_ORDER.forEach((origin) => {
      const items = grouped[origin];
      if (!items || items.length === 0) return;

      // Auto-open groups while filtering marques; otherwise honor user collapse state
      const isCollapsed = !query && collapsedOriginGroups.has(origin);
      const itemsHtml = items
        .map((brand) => buildBrandCheckboxHtml(brand, brandCounts[brand.key] || 0, false))
        .join("");

      htmlParts.push(`
        <li class="brand-group-item${isCollapsed ? " is-collapsed" : ""}" data-origin="${origin}">
          <button
            type="button"
            class="brand-group-toggle"
            data-origin-toggle="${origin}"
            aria-expanded="${String(!isCollapsed)}"
          >
            <span>${origin}</span>
            <span class="brand-group-meta">
              <span>(${items.length})</span>
              <span class="brand-group-chevron" aria-hidden="true">▾</span>
            </span>
          </button>
          <ul class="brand-group-list">
            ${itemsHtml}
          </ul>
        </li>
      `);
    });
  }

  // Empty search feedback when inline marque filter matches nothing
  if (query && visibleTopBrands.length === 0 && expandedMatchCount === 0) {
    htmlParts.push(`<li class="marque-filter-empty">No marques match "${safeEscape(brandSearchQuery)}"</li>`);
  }

  filterList.innerHTML = htmlParts.join("");
  filterList.classList.toggle("is-expanded", showAllBrands);

  // Toggle button only appears when total brands exceed Top 5 limit
  if (toggleBtn) {
    if (remainingBrands.length > 0) {
      toggleBtn.style.display = "block";
      toggleBtn.setAttribute("aria-expanded", String(showAllBrands));
      toggleBtn.textContent = showAllBrands
        ? "− Show less"
        : `+ Show all marques (${fetchedBrands.length})`;
    } else {
      toggleBtn.style.display = "none";
    }
  }
}

function updateResultsHeading(count) {
  const counterText = document.querySelector(".sortbar p strong");
  if (!counterText) return;

  const totalCount = fetchedProducts.length;
  if (shopFilters.search) {
    counterText.textContent = `Found ${count} of ${totalCount} results for "${shopFilters.search}"`;
  } else {
    counterText.textContent = `Showing ${count} of ${totalCount} Products`;
  }
}

function renderActiveFilterChips() {
  const chipsBar = document.getElementById("activeFilterChips");
  if (!chipsBar) return;

  const chips = [];

  shopFilters.brands.forEach((brandKey) => {
    const label = getBrandDisplayName(brandKey);
    chips.push(
      `<button type="button" class="filter-chip" data-chip-type="brand" data-chip-value="${safeEscape(brandKey)}">${safeEscape(label)} <span aria-hidden="true">&times;</span></button>`
    );
  });

  if (shopFilters.featuredOnly) {
    chips.push(
      `<button type="button" class="filter-chip" data-chip-type="featured">Featured <span aria-hidden="true">&times;</span></button>`
    );
  }

  if (shopFilters.search) {
    chips.push(
      `<button type="button" class="filter-chip" data-chip-type="search">Search: "${safeEscape(shopFilters.search)}" <span aria-hidden="true">&times;</span></button>`
    );
  }

  if (chips.length === 0) {
    chipsBar.style.display = "none";
    chipsBar.innerHTML = "";
    return;
  }

  chips.push(`<button type="button" class="filter-chip-clear" data-chip-type="clear-all">Clear All</button>`);
  chipsBar.innerHTML = chips.join("");
  chipsBar.style.display = "flex";
}

function updateDrawerCounters(filteredCount) {
  const applyBtn = document.getElementById("drawerApplyBtn");
  const badgeEl = document.getElementById("mobileFilterBadge");
  const sidebarClearBtn = document.getElementById("sidebarClearBrandsBtn");

  if (applyBtn) {
    applyBtn.textContent = `Show ${filteredCount} ${filteredCount === 1 ? "Tee" : "Tees"}`;
  }

  const activeCount = shopFilters.brands.size + (shopFilters.featuredOnly ? 1 : 0);
  if (badgeEl) {
    if (activeCount > 0) {
      badgeEl.textContent = String(activeCount);
      badgeEl.style.display = "inline-flex";
    } else {
      badgeEl.textContent = "0";
      badgeEl.style.display = "none";
    }
  }

  if (sidebarClearBtn) {
    sidebarClearBtn.style.display = shopFilters.brands.size > 0 ? "inline-flex" : "none";
  }
}

window.clearAllShopFilters = function () {
  shopFilters.brands.clear();
  shopFilters.featuredOnly = false;
  shopFilters.sort = "default";
  shopFilters.search = "";
  brandSearchQuery = "";

  const marqueFilterInput = document.getElementById("marqueFilterInput");
  if (marqueFilterInput) marqueFilterInput.value = "";

  const sortSelect = document.getElementById("sortSelect");
  if (sortSelect) sortSelect.value = "default";
  syncDrawerSortRadios("default");

  const searchInput = document.getElementById("searchInput");
  if (searchInput) searchInput.value = "";

  applyShopFilters();
};

// Compatibility helper for single-brand calls
function applyBrandFilter(brand) {
  shopFilters.brands.clear();
  const clean = (brand || "all").trim().toLowerCase();
  if (clean && clean !== "all") {
    shopFilters.brands.add(clean);
  }
  applyShopFilters();
}

function syncDrawerSortRadios(val) {
  document.querySelectorAll('input[name="drawerSort"]').forEach((radio) => {
    radio.checked = radio.value === val;
  });
}

// Logic for the Sort Dropdown
function sortProducts() {
  const sortEl = document.getElementById("sortSelect");
  shopFilters.sort = sortEl ? sortEl.value : "default";
  syncDrawerSortRadios(shopFilters.sort);
  applyShopFilters(false);
}

// Grid Rendering Logic (Preserves exact product card markup + clean empty state)
function renderGrid(products) {
  const grid = document.getElementById("productGrid");
  if (!grid) return;

  if (!products || products.length === 0) {
    grid.innerHTML = `
      <div class="shop-empty-state">
        <h3>No Matching Tees Found</h3>
        <p>No apparel matched your selected marques or filter combination. Clear filters to view the full fleet.</p>
        <button type="button" class="btn-primary" onclick="clearAllShopFilters()">Clear All Filters</button>
      </div>
    `;
    return;
  }

  grid.innerHTML = products
    .map((product) => {
      const oldprice = parseFloat(product.price) + 200;
      return `
        <div class="card" data-brand="${safeEscape(product.category)}">
          <div class="badge">Sale</div>
          <a href="product_detail.html?id=${product.id}">
            <img src="${safeEscape(product.image)}" alt="${safeEscape(product.name)}" />
          </a>
          <h4>${safeEscape(product.name)}</h4>
          <p class="price">
            <span class="old-price">LE ${oldprice.toFixed(2)}</span>
            <span class="new-price">LE ${parseFloat(product.price).toFixed(2)}</span>
            <span class="save-price">Save LE 200.00</span>
          </p>
          <button class="btn-add" onclick="window.location.href='product_detail.html?id=${product.id}'">
            View Details
          </button>
        </div>
      `;
    })
    .join("");
}

// Logic for the Top-Navbar Search Bar
function searchProducts() {
  const searchInput = document.getElementById("searchInput");
  shopFilters.search = searchInput ? searchInput.value.trim().toLowerCase() : "";
  applyShopFilters(false);
}

// Mobile Slide-Out Filter Drawer Controls
function openFilterDrawer() {
  const sidebar = document.getElementById("shopSidebar");
  const backdrop = document.getElementById("filterDrawerBackdrop");
  const trigger = document.getElementById("mobileFilterTrigger");
  if (!sidebar) return;

  sidebar.classList.add("drawer-open");
  if (backdrop) backdrop.classList.add("active");
  document.body.classList.add("filter-drawer-open");
  if (trigger) trigger.setAttribute("aria-expanded", "true");
}

function closeFilterDrawer() {
  const sidebar = document.getElementById("shopSidebar");
  const backdrop = document.getElementById("filterDrawerBackdrop");
  const trigger = document.getElementById("mobileFilterTrigger");
  if (!sidebar) return;

  sidebar.classList.remove("drawer-open");
  if (backdrop) backdrop.classList.remove("active");
  document.body.classList.remove("filter-drawer-open");
  if (trigger) trigger.setAttribute("aria-expanded", "false");
}

// Event Listeners & Initialization
document.addEventListener("DOMContentLoaded", async () => {
  const brandFilterContainer = document.getElementById("brandFilter");
  if (brandFilterContainer) {
    brandFilterContainer.addEventListener("change", (e) => {
      const cb = e.target;
      if (!cb || !cb.classList.contains("brand-checkbox")) return;

      const val = (cb.value || "").trim().toLowerCase();
      if (val === "all") {
        shopFilters.brands.clear();
      } else if (cb.checked) {
        shopFilters.brands.add(val);
      } else {
        shopFilters.brands.delete(val);
      }
      applyShopFilters();
    });

    brandFilterContainer.addEventListener("click", (e) => {
      const groupBtn = e.target.closest("button[data-origin-toggle]");
      if (!groupBtn) return;

      const origin = groupBtn.dataset.originToggle;
      const groupItem = groupBtn.closest(".brand-group-item");
      if (!origin || !groupItem) return;

      const isNowCollapsed = groupItem.classList.toggle("is-collapsed");
      groupBtn.setAttribute("aria-expanded", String(!isNowCollapsed));
      if (isNowCollapsed) {
        collapsedOriginGroups.add(origin);
      } else {
        collapsedOriginGroups.delete(origin);
      }
    });
  }

  const toggleMoreBtn = document.getElementById("toggleMoreBrandsBtn");
  if (toggleMoreBtn) {
    toggleMoreBtn.addEventListener("click", () => {
      showAllBrands = !showAllBrands;
      if (!showAllBrands) {
        brandSearchQuery = "";
        const marqueInput = document.getElementById("marqueFilterInput");
        if (marqueInput) marqueInput.value = "";
      }
      applyShopFilters(false);
    });
  }

  const marqueFilterInput = document.getElementById("marqueFilterInput");
  if (marqueFilterInput) {
    marqueFilterInput.addEventListener("input", () => {
      brandSearchQuery = marqueFilterInput.value.trim().toLowerCase();
      updateBrandSidebarUI(lastBrandCounts, lastTotalScopedCount, lastFeaturedCount);
    });
  }

  const clearMarqueBtn = document.getElementById("clearMarqueFilterBtn");
  if (clearMarqueBtn) {
    clearMarqueBtn.addEventListener("click", () => {
      brandSearchQuery = "";
      if (marqueFilterInput) {
        marqueFilterInput.value = "";
        marqueFilterInput.focus();
      }
      updateBrandSidebarUI(lastBrandCounts, lastTotalScopedCount, lastFeaturedCount);
    });
  }

  const sidebarClearBtn = document.getElementById("sidebarClearBrandsBtn");
  if (sidebarClearBtn) {
    sidebarClearBtn.addEventListener("click", () => {
      shopFilters.brands.clear();
      applyShopFilters();
    });
  }

  const featuredToggle = document.getElementById("featuredOnlyToggle");
  if (featuredToggle) {
    featuredToggle.addEventListener("change", () => {
      shopFilters.featuredOnly = featuredToggle.checked;
      applyShopFilters();
    });
  }

  const chipsBar = document.getElementById("activeFilterChips");
  if (chipsBar) {
    chipsBar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-chip-type]");
      if (!btn) return;
      const type = btn.dataset.chipType;
      if (type === "brand") {
        shopFilters.brands.delete((btn.dataset.chipValue || "").toLowerCase());
        applyShopFilters();
      } else if (type === "featured") {
        shopFilters.featuredOnly = false;
        applyShopFilters();
      } else if (type === "search") {
        shopFilters.search = "";
        const searchInput = document.getElementById("searchInput");
        if (searchInput) searchInput.value = "";
        applyShopFilters(false);
      } else if (type === "clear-all") {
        window.clearAllShopFilters();
      }
    });
  }

  const drawerSortOptions = document.getElementById("drawerSortOptions");
  if (drawerSortOptions) {
    drawerSortOptions.addEventListener("change", (e) => {
      if (e.target && e.target.name === "drawerSort") {
        const val = e.target.value;
        const sortSelect = document.getElementById("sortSelect");
        if (sortSelect) sortSelect.value = val;
        shopFilters.sort = val;
        applyShopFilters(false);
      }
    });
  }

  const triggerBtn = document.getElementById("mobileFilterTrigger");
  const closeBtn = document.getElementById("closeFilterDrawerBtn");
  const backdrop = document.getElementById("filterDrawerBackdrop");
  const applyBtn = document.getElementById("drawerApplyBtn");
  const resetBtn = document.getElementById("drawerResetBtn");

  if (triggerBtn) triggerBtn.addEventListener("click", openFilterDrawer);
  if (closeBtn) closeBtn.addEventListener("click", closeFilterDrawer);
  if (backdrop) {
    let isMouseDownOnBackdrop = false;
    backdrop.addEventListener("mousedown", (e) => {
      isMouseDownOnBackdrop = (e.target === backdrop);
    });
    backdrop.addEventListener("mouseup", (e) => {
      if (isMouseDownOnBackdrop && e.target === backdrop) {
        closeFilterDrawer();
      }
      isMouseDownOnBackdrop = false;
    });
    document.addEventListener("mouseup", (e) => {
      if (e.target !== backdrop) {
        isMouseDownOnBackdrop = false;
      }
    });
  }
  if (applyBtn) applyBtn.addEventListener("click", closeFilterDrawer);
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      window.clearAllShopFilters();
    });
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeFilterDrawer();
  });

  window.addEventListener("resize", () => {
    if (window.innerWidth > 992) closeFilterDrawer();
  });

  await loadBrandsSidebar(); // 1st: Load brands & classify origin groups
  await loadProducts();      // 2nd: Load products + apply URL filters + render UI
});
