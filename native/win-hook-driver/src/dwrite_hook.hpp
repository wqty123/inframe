#pragma once

#include <cstdint>
#include <string>
#include <unordered_map>

namespace inframe::hook {

/// DirectWrite `IDWriteTextLayout` instances are immutable once created.
/// Therefore L4 in-place text replacement intercepts `IDWriteFactory::CreateTextLayout`
/// to map original layout handles to shadow translated `IDWriteTextLayout*` clones,
/// and swaps them dynamically inside `ID2D1RenderTarget::DrawTextLayout`.
/// Dropping the shadow map restores original rendering immediately with zero memory corruption.
struct ShadowLayoutEntry {
    uintptr_t original_layout_ptr = 0;
    uintptr_t shadow_layout_ptr = 0;
    std::u16string original_text;
    std::u16string replaced_text;
};

class DirectWriteShadowCache {
public:
    void RegisterReplacement(ShadowLayoutEntry entry) {
        entries_[entry.original_layout_ptr] = std::move(entry);
    }

    uintptr_t ResolveForDraw(uintptr_t original_layout_ptr, bool policy_active) const {
        if (!policy_active) {
            return original_layout_ptr;
        }
        auto it = entries_.find(original_layout_ptr);
        if (it == entries_.end() || it->second.shadow_layout_ptr == 0) {
            return original_layout_ptr;
        }
        return it->second.shadow_layout_ptr;
    }

    void RollbackAll() {
        entries_.clear();
    }

    size_t Size() const { return entries_.size(); }

private:
    std::unordered_map<uintptr_t, ShadowLayoutEntry> entries_;
};

} // namespace inframe::hook
