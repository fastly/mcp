use std::cell::Cell;
use std::ptr::null_mut;
use std::rc::Rc;

use rquickjs::allocator::{Allocator, RustAllocator};

/// Limits how much memory a snippet can use, and remembers when it asked for too much.
///
/// QuickJS has its own limit, but doesn't tell us about it, and the snippet would only look stuck.
pub struct LimitedAllocator {
    // Can go slightly below zero, because allocations get rounded up.
    left: isize,
    exhausted: Rc<Cell<bool>>,
}

impl LimitedAllocator {
    pub fn new(limit: usize, exhausted: Rc<Cell<bool>>) -> Self {
        Self {
            left: limit as isize,
            exhausted,
        }
    }

    fn reserve(&mut self, bytes: usize) -> bool {
        let fits = isize::try_from(bytes).is_ok_and(|bytes| bytes <= self.left);
        if !fits {
            self.exhausted.set(true);
        }
        fits
    }

    fn charge(&mut self, ptr: *mut u8) -> *mut u8 {
        if !ptr.is_null() {
            // SAFETY: this pointer comes from RustAllocator.
            self.left -= unsafe { RustAllocator::usable_size(ptr) } as isize;
        }
        ptr
    }
}

// SAFETY: this only forwards to RustAllocator.
unsafe impl Allocator for LimitedAllocator {
    fn alloc(&mut self, size: usize) -> *mut u8 {
        if !self.reserve(size) {
            return null_mut();
        }
        let ptr = RustAllocator.alloc(size);
        self.charge(ptr)
    }

    fn calloc(&mut self, count: usize, size: usize) -> *mut u8 {
        if !self.reserve(count.saturating_mul(size)) {
            return null_mut();
        }
        let ptr = RustAllocator.calloc(count, size);
        self.charge(ptr)
    }

    unsafe fn dealloc(&mut self, ptr: *mut u8) {
        unsafe {
            self.left += RustAllocator::usable_size(ptr) as isize;
            RustAllocator.dealloc(ptr);
        }
    }

    unsafe fn realloc(&mut self, ptr: *mut u8, new_size: usize) -> *mut u8 {
        let old_size = unsafe { RustAllocator::usable_size(ptr) };
        if !self.reserve(new_size.saturating_sub(old_size)) {
            return null_mut();
        }
        let ptr = unsafe { RustAllocator.realloc(ptr, new_size) };
        if !ptr.is_null() {
            self.left += old_size as isize;
        }
        self.charge(ptr)
    }

    unsafe fn usable_size(ptr: *mut u8) -> usize {
        unsafe { RustAllocator::usable_size(ptr) }
    }
}
