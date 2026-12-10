// =====================
// CART DISPLAY LOGIC
// =====================

// Get cart items from localStorage
let cart = JSON.parse(localStorage.getItem("cart")) || [];

// Cart container (only exists on cart.html)
let cartContainer = document.getElementById('cartItems');

if (cartContainer) {
  // Clear existing content
  cartContainer.innerHTML = "";

  // Render each cart item
  cart.forEach(item => {
    // Create item container
    let itemDiv = document.createElement('div');
    itemDiv.classList.add('cart-item');

    // Make sure image path is correct relative to cart.html
    let imgPath = item.image;
    if (!imgPath.startsWith('/') && !imgPath.startsWith('http')) {
      imgPath = imgPath.replace(/^(\.\.\/)+/, ''); 
      imgPath = 'images/' + imgPath.split('/').pop(); 
    }

    // Set inner HTML
    itemDiv.innerHTML = `
      <img src="${imgPath}" alt="${item.name}" class="cart-item-image">
      <div class="cart-item-details">
        <p class="cart-item-name">${item.name}</p>
        <p class="cart-item-price">LE ${item.price}</p>
        <p class="cart-item-quantity">Quantity: ${item.quantity}</p>
      </div>
    `;

    cartContainer.appendChild(itemDiv);
  });
}

// Update cart indicator (do not overwrite script.js definition if already loaded)
if (typeof window.updateCartIndicator !== 'function') {
  window.updateCartIndicator = function() {
    const indicator = document.getElementById("cart-indicator") || document.getElementById("cart-count");
    if (!indicator) return; 

    const currentCart = JSON.parse(localStorage.getItem("cart")) || [];
    
    if (currentCart.length > 0) {
      indicator.classList.add("active");
      indicator.style.display = 'block';
    } else {
      indicator.classList.remove("active");
      indicator.style.display = 'none';
    }
  };
}

// Logic to show the In-App Pop-up for Checkout (do not overwrite script.js definition)
if (typeof window.proceedToCheckout !== 'function') {
  window.proceedToCheckout = function() {
    const currentCart = JSON.parse(localStorage.getItem("cart")) || [];
    
    if (currentCart.length === 0) {
      // 1. Get the modal element
      const modal = document.getElementById("emptyCartModal");
      
      if (modal) {
        // 2. Show the modal (using flex to center it as per style.css)
        modal.style.display = "flex";

        // 3. Setup Close Button
        const closeBtn = document.getElementById("modalCloseBtn");
        if (closeBtn) {
          closeBtn.onclick = function() {
            modal.style.display = "none";
          }
        }

        // 4. Setup 'Start Shopping' Button
        const shopBtn = document.getElementById("modalShopBtn");
        if (shopBtn) {
          shopBtn.onclick = function() {
            window.location.href = "shop.html";
          }
        }

        // 5. Close if user clicks directly on the backdrop (ignore text-selection drags)
        if (modal.dataset.backdropBound !== "true") {
          modal.dataset.backdropBound = "true";
          let isMouseDownOnOverlay = false;

          modal.addEventListener("mousedown", (event) => {
            isMouseDownOnOverlay = (event.target === modal);
          });

          modal.addEventListener("mouseup", (event) => {
            if (isMouseDownOnOverlay && event.target === modal) {
              modal.style.display = "none";
            }
            isMouseDownOnOverlay = false;
          });

          document.addEventListener("mouseup", (event) => {
            if (event.target !== modal) {
              isMouseDownOnOverlay = false;
            }
          });

          document.addEventListener("keydown", (event) => {
            if (event.key === "Escape" && modal.style.display !== "none" && modal.style.display !== "") {
              modal.style.display = "none";
            }
          });
        }
      } else {
        // Fallback just in case HTML is missing
        alert("Your cart is empty!");
      }
    } else {
      // Cart has items -> Go to checkout
      window.location.href = 'checkout.html';
    }
  };
}

// Run on page load
document.addEventListener("DOMContentLoaded", () => {
  if (typeof window.updateCartIndicator === 'function') {
    window.updateCartIndicator();
  }
});