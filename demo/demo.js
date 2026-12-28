(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

  let refreshCount = 0;
  let activeStatus = "all";
  let ordersRequestSeq = 0;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function renderProfile(payload) {
    const data = payload.data;
    $("user-initials").textContent = data.user.initials;
    $("user-name").textContent = data.user.name;
    $("user-email").textContent = data.user.email;
    $("notif-count").textContent = String(data.notifications);
    $("stat-open").textContent = String(data.stats.openTickets);
    $("stat-resolved").textContent = String(data.stats.resolved);
    $("stat-response").textContent = data.stats.avgResponseMinutes + " min";
  }

  function statusClass(status) {
    const key = String(status).toLowerCase();
    if (key === "shipped") return "status status-shipped";
    if (key === "pending") return "status status-pending";
    return "status status-cancelled";
  }

  function renderOrders(payload) {
    const data = payload.data;
    const body = $("orders-body");
    body.replaceChildren();

    for (const order of data.orders) {
      const row = el("tr");

      const idCell = el("td");
      idCell.append(el("span", "order-id", order.id));
      row.append(idCell);

      const customerCell = el("td");
      const customer = el("div");
      customer.append(el("div", "customer-name", order.customer.name));
      customer.append(el("div", "customer-email", order.customer.email));
      customerCell.append(customer);
      row.append(customerCell);

      const statusCell = el("td");
      statusCell.append(el("span", statusClass(order.status), order.status));
      row.append(statusCell);

      const itemsCell = el("td", "num", order.items === 1 ? "1 item" : order.items + " items");
      row.append(itemsCell);

      const totalCell = el("td", "num");
      totalCell.dataset.testid = "order-total";
      totalCell.append(el("span", "total", usd.format(order.total)));
      row.append(totalCell);

      row.dataset.orderId = order.id;
      body.append(row);
    }

    const summary = $("orders-summary");
    summary.replaceChildren();
    const countText = data.orders.length === 1 ? "1 order" : data.orders.length + " orders";
    const left = el("span");
    left.append(
      document.createTextNode("Showing "),
      el("strong", null, countText),
      document.createTextNode(" placed " + shortDate.format(new Date(data.orders[data.orders.length - 1].placedAt)) + " – " + shortDate.format(new Date(data.orders[0].placedAt)))
    );
    const right = el("span");
    right.append(document.createTextNode("Revenue "), el("strong", null, usd.format(data.summary.revenue)));
    summary.append(left, right);
  }

  function renderProduct(payload) {
    const product = payload.data.product;
    $("product-name").textContent = product.name;
    $("product-sku").textContent = "SKU " + product.sku;
    $("product-price").textContent = usd.format(product.price);
    $("product-rating").textContent = product.rating + " ★ (" + product.reviews + " reviews)";
    $("product-stock").textContent = product.stock + " in stock";
  }

  function renderTeam(payload) {
    const team = payload.team;
    $("team-lead").textContent = team.lead;
    $("team-members").textContent = team.members + " members";
    $("team-timezone").textContent = team.timezone;
  }

  function renderAnnouncement(payload) {
    const announcement = payload.announcement;
    $("announce-title").textContent = announcement.title;
    $("announce-code").textContent = announcement.code;
    $("announce").hidden = false;
  }

  async function loadProfile() {
    const response = await fetch("/api/profile");
    renderProfile(await response.json());
  }

  async function loadOrders() {
    const seq = ++ordersRequestSeq;
    const response = await fetch("/api/orders?status=" + encodeURIComponent(activeStatus));
    const payload = await response.json();
    if (seq !== ordersRequestSeq) return;
    renderOrders(payload);
  }

  async function loadProduct() {
    const response = await fetch("/api/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operationName: "ProductDetails",
        query:
          "query ProductDetails { product { id name sku price stock rating reviews } }",
        variables: {}
      })
    });
    renderProduct(await response.json());
  }

  function loadTeam() {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "/api/team");
      xhr.responseType = "json";
      xhr.onload = () => {
        if (xhr.response) renderTeam(xhr.response);
        resolve();
      };
      xhr.onerror = () => resolve();
      xhr.send();
    });
  }

  function loadAnnouncement() {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "/api/announcements");
      xhr.onload = () => {
        try {
          renderAnnouncement(JSON.parse(xhr.responseText));
        } catch {
          /* ignore */
        }
        resolve();
      };
      xhr.onerror = () => resolve();
      xhr.send();
    });
  }

  function loadAll() {
    return Promise.allSettled([loadProfile(), loadOrders(), loadProduct(), loadTeam(), loadAnnouncement()]);
  }
  async function loadStress() {
    const button = $("stress-btn");
    button.disabled = true;
    button.textContent = "Stress running…";
    $("stress-panel").hidden = false;
    $("stress-count").textContent = "Loading…";
    const requests = [];
    for (let batch = 0; batch < 12; batch++) {
      for (let slot = 0; slot < 10; slot++) {
        requests.push(
          fetch("/api/stress?b=" + batch + "&s=" + slot)
            .then((response) => response.json())
            .catch(() => null)
        );
      }
    }
    const payloads = (await Promise.all(requests)).filter(Boolean);
    $("stress-count").textContent = payloads.length + " calls";
    button.textContent = "Stress loaded";
    const body = $("stress-body");
    body.replaceChildren();
    for (const payload of payloads.slice(0, 24)) {
      const record = payload.record;
      const row = el("tr");
      row.append(el("td", "order-id", record.ticket));
      row.append(el("td", null, record.owner));
      row.append(el("td", null, record.status));
      const amountCell = el("td", "num", usd.format(record.amount));
      amountCell.dataset.testid = "stress-amount";
      row.append(amountCell);
      body.append(row);
    }
  }


  document.querySelectorAll(".filter").forEach((button) => {
    button.addEventListener("click", () => {
      activeStatus = button.dataset.status || "all";
      document.querySelectorAll(".filter").forEach((b) => b.classList.toggle("is-active", b === button));
      loadOrders();
    });
  });

  $("refresh-btn").addEventListener("click", () => {
    refreshCount++;
    $("refresh-count").textContent = String(refreshCount);
    loadAll();
  });

  $("stress-btn").addEventListener("click", loadStress);

  loadAll();
})();
