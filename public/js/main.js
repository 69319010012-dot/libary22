// =====================================================================
// main.js : พฤติกรรมฝั่งเบราว์เซอร์ของระบบยืม-คืนหนังสือ
// - Loading State: ฟอร์มที่มี attribute data-loading จะปิดปุ่มและแสดง spinner
//   ระหว่างส่งข้อมูล ป้องกันการกดส่งซ้ำ
// - Modal ยืนยันการลบหนังสือ: ใส่ชื่อหนังสือและ action ของฟอร์มลบตามรายการที่เลือก
// - คำใบ้เลขหมู่หนังสือ: ตรวจเลขหลักแรกให้ตรงกับหมวดหมู่ DDC ที่เลือก
// =====================================================================

// ---------------------------------------------------------------------
// 1) Loading State
// ---------------------------------------------------------------------
document.addEventListener('submit', function (event) {
  var form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-loading')) {
    return;
  }

  var button = form.querySelector('button[type="submit"]');
  if (!button || button.disabled) {
    return;
  }

  button.disabled = true;
  button.setAttribute('aria-busy', 'true');

  var spinner = document.createElement('span');
  spinner.className = 'spinner-border spinner-border-sm me-1';
  spinner.setAttribute('role', 'status');
  spinner.setAttribute('aria-hidden', 'true');
  button.prepend(spinner);
});

// ---------------------------------------------------------------------
// 2) Modal ยืนยันการลบหนังสือ
// ---------------------------------------------------------------------
(function () {
  var deleteModal = document.getElementById('deleteModal');
  if (!deleteModal) {
    return;
  }

  deleteModal.addEventListener('show.bs.modal', function (event) {
    var button = event.relatedTarget;
    if (!button) {
      return;
    }

    var id = button.getAttribute('data-book-id');
    var bookTitle = button.getAttribute('data-book-title') || '';
    var form = document.getElementById('deleteBookForm');
    var titleEl = document.getElementById('deleteBookTitle');

    if (form && id) {
      form.setAttribute('action', '/admin/books/' + encodeURIComponent(id) + '/delete');
    }
    if (titleEl) {
      titleEl.textContent = bookTitle;
    }
  });
})();

// ---------------------------------------------------------------------
// 2.1) Modal ยืนยันการลบสมาชิก
// ---------------------------------------------------------------------
(function () {
  var modal = document.getElementById('deleteMemberModal');
  if (!modal) {
    return;
  }

  modal.addEventListener('show.bs.modal', function (event) {
    var button = event.relatedTarget;
    if (!button) {
      return;
    }

    var id = button.getAttribute('data-member-id');
    var name = button.getAttribute('data-member-name') || '';
    var username = button.getAttribute('data-member-username') || '';
    var borrows = Number(button.getAttribute('data-member-borrows') || 0);

    var form = document.getElementById('deleteMemberForm');
    var nameEl = document.getElementById('deleteMemberName');
    var usernameEl = document.getElementById('deleteMemberUsername');
    var warnEl = document.getElementById('deleteMemberWarn');
    var submitBtn = document.getElementById('deleteMemberSubmit');

    if (form && id) {
      form.setAttribute('action', '/admin/members/' + encodeURIComponent(id) + '/delete');
    }
    if (nameEl) {
      nameEl.textContent = name;
    }
    if (usernameEl) {
      usernameEl.textContent = username ? 'ชื่อผู้ใช้: ' + username : '';
    }
    if (warnEl) {
      warnEl.textContent = borrows > 0
        ? 'สมาชิกคนนี้มีประวัติการยืม ' + borrows + ' ครั้ง จึงไม่สามารถลบได้'
        : 'เมื่อลบแล้วจะกู้คืนไม่ได้';
    }
    if (submitBtn) {
      submitBtn.disabled = borrows > 0;
    }
  });
})();

// ---------------------------------------------------------------------
// 2.2) Modal ยืนยันการลบหมวดหมู่ DDC
// ---------------------------------------------------------------------
(function () {
  var modal = document.getElementById('deleteCategoryModal');
  if (!modal) {
    return;
  }

  modal.addEventListener('show.bs.modal', function (event) {
    var button = event.relatedTarget;
    if (!button) {
      return;
    }

    var id = button.getAttribute('data-category-id');
    var code = button.getAttribute('data-category-code') || '';
    var name = button.getAttribute('data-category-name') || '';
    var bookCount = Number(button.getAttribute('data-book-count') || 0);
    var subCount = Number(button.getAttribute('data-sub-count') || 0);

    var form = document.getElementById('deleteCategoryForm');
    var labelEl = document.getElementById('deleteCategoryLabel');
    var warnEl = document.getElementById('deleteCategoryWarn');
    var submitBtn = document.getElementById('deleteCategorySubmit');

    if (form && id) {
      form.setAttribute('action', '/admin/categories/' + encodeURIComponent(id) + '/delete');
    }
    if (labelEl) {
      labelEl.textContent = (code + ' ' + name).trim();
    }
    if (warnEl) {
      if (bookCount > 0) {
        warnEl.textContent = 'หมวดนี้มีหนังสือ ' + bookCount + ' ชื่อเรื่องอยู่ จึงไม่สามารถลบได้';
      } else if (subCount > 0) {
        warnEl.textContent = 'หมวดหลักนี้มีหมวดย่อย ' + subCount + ' หมวดอยู่ จึงไม่สามารถลบได้';
      } else {
        warnEl.textContent = 'เมื่อลบแล้วจะกู้คืนไม่ได้';
      }
    }
    if (submitBtn) {
      submitBtn.disabled = bookCount > 0 || subCount > 0;
    }
  });
})();

// ---------------------------------------------------------------------
// 3) คำใบ้เลขหมู่หนังสือตามหมวดหมู่ DDC ที่เลือก
// ---------------------------------------------------------------------
(function () {
  var categorySelect = document.getElementById('category_id');
  var callInput = document.getElementById('call_number');
  var hint = document.getElementById('callNumberHint');

  if (!categorySelect || !callInput || !hint) {
    return;
  }

  function updateHint() {
    var option = categorySelect.options[categorySelect.selectedIndex];
    var code = option ? option.getAttribute('data-code') : '';
    var value = callInput.value.trim();

    hint.classList.remove('text-success', 'text-danger');

    if (!code) {
      hint.textContent = 'เลือกหมวดหมู่ก่อน แล้วเลขหมู่ต้องขึ้นต้นด้วยเลขของหมวดนั้น';
      return;
    }

    var digit = code.charAt(0);

    if (!value) {
      hint.textContent = 'หมวด ' + code + ' ต้องใช้เลขหมู่ที่ขึ้นต้นด้วย ' + digit + ' เช่น ' + code + '...';
      return;
    }

    if (/^\d{3}(\.\d{1,4})?$/.test(value) && value.charAt(0) === digit) {
      hint.textContent = 'เลขหมู่ ' + value + ' ตรงกับหมวด ' + code + ' เรียบร้อย';
      hint.classList.add('text-success');
    } else {
      hint.textContent = 'ไม่ตรงกับหมวด ' + code + ' — เลขหมู่ต้องเป็น 3 หลัก ขึ้นต้นด้วย ' + digit + ' เช่น ' + code;
      hint.classList.add('text-danger');
    }
  }

  categorySelect.addEventListener('change', updateHint);
  callInput.addEventListener('input', updateHint);
  updateHint();
})();

// ---------------------------------------------------------------------
// 4) ฟอร์มสร้างรายการยืม: แสดงโควตาสมาชิก + จำกัดการเลือกหนังสือ
// ---------------------------------------------------------------------
(function () {
  var form = document.getElementById('borrowForm');
  if (!form) {
    return;
  }

  var MAX_BOOKS = 3;
  var memberSelect = document.getElementById('user_id');
  var memberInfo = document.getElementById('borrowMemberInfo');
  var memberName = document.getElementById('borrowMemberName');
  var memberActive = document.getElementById('borrowMemberActive');
  var memberRemaining = document.getElementById('borrowMemberRemaining');
  var countEl = document.getElementById('borrowSelectedCount');
  var searchInput = document.getElementById('bookSearch');
  var emptyMsg = document.getElementById('bookSearchEmpty');
  var items = Array.prototype.slice.call(form.querySelectorAll('.borrow-book-item'));
  var boxes = items.map(function (item) {
    return item.querySelector('input[type="checkbox"]');
  });

  function getActiveCount() {
    if (!memberSelect || !memberSelect.value) {
      return null;
    }
    var opt = memberSelect.options[memberSelect.selectedIndex];
    return Number(opt.getAttribute('data-active') || 0);
  }

  function getMaxSelectable() {
    var active = getActiveCount();
    if (active === null) {
      return MAX_BOOKS;
    }
    return Math.max(0, MAX_BOOKS - active);
  }

  function updateMemberInfo() {
    if (!memberInfo || !memberSelect) {
      return;
    }
    if (!memberSelect.value) {
      memberInfo.classList.add('d-none');
      return;
    }
    var opt = memberSelect.options[memberSelect.selectedIndex];
    var active = Number(opt.getAttribute('data-active') || 0);
    var remaining = Math.max(0, MAX_BOOKS - active);

    memberInfo.classList.remove('d-none');
    memberInfo.classList.toggle('is-full', remaining === 0);
    if (memberName) memberName.textContent = opt.getAttribute('data-name') || '';
    if (memberActive) memberActive.textContent = String(active);
    if (memberRemaining) memberRemaining.textContent = String(remaining);
  }

  function updateSelection() {
    var max = getMaxSelectable();
    var selected = boxes.filter(function (cb) {
      return cb.checked;
    }).length;

    // ถ้าเลือกเกินโควตา (เช่น เปลี่ยนสมาชิก) ให้ยกเลิกการเลือกจากรายการท้ายสุดก่อน
    for (var i = boxes.length - 1; i >= 0 && selected > max; i--) {
      if (boxes[i].checked) {
        boxes[i].checked = false;
        selected--;
      }
    }

    boxes.forEach(function (cb) {
      var unavailable = cb.getAttribute('data-unavailable') === '1';
      cb.disabled = unavailable || (selected >= max && !cb.checked);
    });

    items.forEach(function (item) {
      var cb = item.querySelector('input[type="checkbox"]');
      item.classList.toggle('is-unavailable', cb.disabled && !cb.checked);
    });

    if (countEl) {
      countEl.textContent = selected + ' / ' + max + ' เล่ม';
    }
  }

  if (memberSelect) {
    memberSelect.addEventListener('change', function () {
      updateMemberInfo();
      updateSelection();
    });
  }

  boxes.forEach(function (cb) {
    cb.addEventListener('change', updateSelection);
  });

  if (searchInput) {
    searchInput.addEventListener('input', function () {
      var q = searchInput.value.trim().toLowerCase();
      var visible = 0;
      items.forEach(function (item) {
        var match = !q || item.textContent.toLowerCase().indexOf(q) !== -1;
        item.classList.toggle('d-none', !match);
        if (match) visible++;
      });
      if (emptyMsg) emptyMsg.classList.toggle('d-none', visible > 0);
    });
  }

  updateMemberInfo();
  updateSelection();
})();

// ---------------------------------------------------------------------
// 5) Modal ยืนยันการรับคืนหนังสือ
// ---------------------------------------------------------------------
(function () {
  var modal = document.getElementById('returnBookModal');
  if (!modal) {
    return;
  }

  modal.addEventListener('show.bs.modal', function (event) {
    var button = event.relatedTarget;
    if (!button) {
      return;
    }

    var itemId = button.getAttribute('data-item-id');
    var title = button.getAttribute('data-book-title') || '';
    var dueDate = button.getAttribute('data-due-date') || '';
    var dueDateThai = button.getAttribute('data-due-date-thai') || dueDate;
    var overdueDays = Number(button.getAttribute('data-overdue-days') || 0);
    var fine = button.getAttribute('data-fine') || '0.00';
    var next = button.getAttribute('data-next') || 'detail';

    var form = document.getElementById('returnBookForm');
    var titleEl = document.getElementById('returnBookTitle');
    var dueEl = document.getElementById('returnDueDate');
    var overdueEl = document.getElementById('returnOverdueDays');
    var fineEl = document.getElementById('returnFine');
    var warnEl = document.getElementById('returnOverdueWarn');
    var infoEl = document.getElementById('returnOnTimeInfo');
    var nextEl = document.getElementById('returnNext');

    if (form && itemId) {
      form.setAttribute('action', '/admin/returns/' + encodeURIComponent(itemId));
    }
    if (titleEl) {
      titleEl.textContent = title;
    }
    if (dueEl) {
      dueEl.textContent = dueDateThai === dueDate ? dueDate : dueDateThai + ' (' + dueDate + ')';
    }
    if (overdueEl) {
      overdueEl.textContent = overdueDays + ' วัน';
    }
    if (fineEl) {
      fineEl.textContent = fine + ' บาท';
    }
    if (warnEl) {
      warnEl.classList.toggle('d-none', overdueDays <= 0);
    }
    if (infoEl) {
      infoEl.classList.toggle('d-none', overdueDays > 0);
    }
    if (nextEl) {
      nextEl.value = next === 'list' ? 'list' : 'detail';
    }
  });
})();
