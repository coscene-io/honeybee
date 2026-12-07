// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { NalFlags, scanNalFast } from "./scanNalFast";

// Real libx264 (bf=2) access units from inspectVideoPacket.test.ts
const H264_BFRAME_KEY = Uint8Array.from(
  Buffer.from(
    "00000109100000016764000aacd94426c044000003000400000300283c48965800000168ebe3cb22c00000016588840012fffee8c9fccb2b2fe3d437b34629b349a71cc23d1d23feb907664bc821c159078b89c1",
    "hex",
  ),
);
const H264_REF_P = Uint8Array.from(Buffer.from("0000010930000001419a236c411ffeb52bef", "hex"));
const H264_REF_B = Uint8Array.from(Buffer.from("0000010950000001419e4178821f02c7", "hex"));
// Same B-slice payload with nal_ref_idc = 0 (header 0x01 instead of 0x41 -> non-reference disposable B-frame)
const H264_DISPOSABLE_B = Uint8Array.from(Buffer.from("0000010950000001019e4178821f02c7", "hex"));

// Non-low-latency H.264 Baseline SPS (no VUI) + PPS + IDR
const H264_NON_LL_SPS_IDR = new Uint8Array([
  0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x0a, 0xf8, 0x41, 0xa2, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c,
  0x80, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,
]);

// Already low-latency H.264 SPS + IDR
const H264_ALREADY_LL_SPS_IDR = new Uint8Array([
  0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1e, 0xac, 0xb2, 0x01, 0x40, 0x5f, 0xf2, 0xe0, 0x2d, 0x40,
  0x40, 0x40, 0x50, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x20, 0xf1, 0x62, 0xe4,
  0x80, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21,
]);

// Real libx265 (bf=2) access units from inspectVideoPacket.test.ts
const H265_BFRAME_KEY = Uint8Array.from(
  Buffer.from(
    "00000146011000000140010c01ffff01600000030090000003000003001e95900900000142010101600000030090000003000003001ea020810596564924caf0168080000003008000000302840000014401c172b422400000012801af26fa5585fffc939ffd6a121e216529f9e0",
    "hex",
  ),
);
const H265_TRAIL_R_P = Uint8Array.from(
  Buffer.from("0000014601300000010201d0195f843191f902", "hex"),
);
const H265_TRAIL_R_B = Uint8Array.from(Buffer.from("0000014601500000010201e04497e199bea0", "hex"));
// TRAIL_N (type 0, header byte 0x00 instead of 0x02) carrying the same B-slice
const H265_TRAIL_N_B = Uint8Array.from(Buffer.from("0000014601500000010001e04497e199bea0", "hex"));

describe("scanNalFast", () => {
  it("classifies H.264 keyframes, SPS rewrite eligibility, reference/disposable slices, and B-slices", () => {
    // 1. Non-low-latency SPS + PPS + IDR -> Keyframe, HasSps, HasPps, MayNeedSpsRewrite
    const nonLl = scanNalFast("h264", H264_NON_LL_SPS_IDR);
    expect(nonLl.flags & NalFlags.AnnexB).not.toBe(0);
    expect(nonLl.flags & NalFlags.Keyframe).not.toBe(0);
    expect(nonLl.flags & NalFlags.HasSps).not.toBe(0);
    expect(nonLl.flags & NalFlags.HasPps).not.toBe(0);
    expect(nonLl.flags & NalFlags.MayNeedSpsRewrite).not.toBe(0);
    expect(nonLl.flags & NalFlags.Disposable).toBe(0);
    expect(nonLl.flags & NalFlags.Malformed).toBe(0);
    expect(nonLl.spsOffset).toBe(3);
    expect(nonLl.spsLength).toBe(7);

    // 2. Already low-latency SPS + IDR -> MayNeedSpsRewrite is NOT set
    const alreadyLl = scanNalFast("h264", H264_ALREADY_LL_SPS_IDR);
    expect(alreadyLl.flags & NalFlags.Keyframe).not.toBe(0);
    expect(alreadyLl.flags & NalFlags.HasSps).not.toBe(0);
    expect(alreadyLl.flags & NalFlags.MayNeedSpsRewrite).toBe(0);
    expect(alreadyLl.hasBFrames).toBe(false);

    // 3. Real B-frame H.264 keyframe -> hasBFrames=true and MayNeedSpsRewrite is NOT set!
    const bKey = scanNalFast("h264", H264_BFRAME_KEY);
    expect(bKey.flags & NalFlags.Keyframe).not.toBe(0);
    expect(bKey.flags & NalFlags.HasSps).not.toBe(0);
    expect(bKey.flags & NalFlags.HasPps).not.toBe(0);
    expect(bKey.flags & NalFlags.MayNeedSpsRewrite).toBe(0);
    expect(bKey.hasBFrames).toBe(true);

    // 4. IDR-only packet without SPS -> Keyframe=1, MayNeedSpsRewrite=0
    const idrOnly = scanNalFast("h264", new Uint8Array([0x00, 0x00, 0x01, 0x65, 0x88, 0x84]));
    expect(idrOnly.flags & NalFlags.Keyframe).not.toBe(0);
    expect(idrOnly.flags & NalFlags.HasSps).toBe(0);
    expect(idrOnly.flags & NalFlags.MayNeedSpsRewrite).toBe(0);
    expect(idrOnly.spsOffset).toBe(-1);
    expect(idrOnly.spsLength).toBe(0);

    // 5. Reference P-slice -> not disposable, not B-slice
    const refP = scanNalFast("h264", H264_REF_P);
    expect(refP.flags & NalFlags.AnnexB).not.toBe(0);
    expect(refP.flags & NalFlags.Keyframe).toBe(0);
    expect(refP.flags & NalFlags.Disposable).toBe(0);
    expect(refP.flags & NalFlags.IsBSlice).toBe(0);

    // 6. Reference hierarchical B-slice (nal_ref_idc > 0) -> IsBSlice=1, Disposable=0!
    const refB = scanNalFast("h264", H264_REF_B);
    expect(refB.flags & NalFlags.IsBSlice).not.toBe(0);
    expect(refB.flags & NalFlags.Disposable).toBe(0);

    // 7. Non-reference leaf B-slice (nal_ref_idc === 0) -> IsBSlice=1, Disposable=1!
    const dispB = scanNalFast("h264", H264_DISPOSABLE_B);
    expect(dispB.flags & NalFlags.IsBSlice).not.toBe(0);
    expect(dispB.flags & NalFlags.Disposable).not.toBe(0);
    expect(dispB.flags & NalFlags.Malformed).toBe(0);
  });

  it("never marks multi-slice frames with a trailing IDR or mixed ref/non-ref slices as Disposable", () => {
    // First slice is non-ref (0x01), second slice is IDR (0x65)
    const trailingIdr = new Uint8Array([
      0x00, 0x00, 0x01, 0x01, 0x9e, 0x41, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,
    ]);
    const res1 = scanNalFast("h264", trailingIdr);
    expect(res1.flags & NalFlags.Keyframe).not.toBe(0);
    expect(res1.flags & NalFlags.Disposable).toBe(0);

    // First slice is non-ref (0x01), second slice is reference P (0x41)
    const mixedRef = new Uint8Array([
      0x00, 0x00, 0x01, 0x01, 0x9e, 0x41, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x23,
    ]);
    const res2 = scanNalFast("h264", mixedRef);
    expect(res2.flags & NalFlags.Keyframe).toBe(0);
    expect(res2.flags & NalFlags.Disposable).toBe(0);
  });

  it("classifies H.265 IRAP keyframes, parameter sets, non-reference sub-layers, B-slices, and trailing IDR", () => {
    const ppsMap = new Map<number, number>();

    // 1. Keyframe (VPS + SPS + PPS + IDR_N_LP)
    const key = scanNalFast("h265", H265_BFRAME_KEY, ppsMap);
    expect(key.flags & NalFlags.AnnexB).not.toBe(0);
    expect(key.flags & NalFlags.Keyframe).not.toBe(0);
    expect(key.flags & NalFlags.HasVps).not.toBe(0);
    expect(key.flags & NalFlags.HasSps).not.toBe(0);
    expect(key.flags & NalFlags.HasPps).not.toBe(0);
    expect(key.flags & NalFlags.MayNeedSpsRewrite).toBe(0);
    expect(key.flags & NalFlags.Disposable).toBe(0);
    expect(key.hasBFrames).toBe(true);
    expect(ppsMap.size).toBeGreaterThan(0);

    // 2. TRAIL_R P-slice -> not disposable, not B-slice
    const trailRP = scanNalFast("h265", H265_TRAIL_R_P, ppsMap);
    expect(trailRP.flags & NalFlags.Disposable).toBe(0);
    expect(trailRP.flags & NalFlags.IsBSlice).toBe(0);

    // 3. TRAIL_R B-slice -> IsBSlice=1, Disposable=0
    const trailRB = scanNalFast("h265", H265_TRAIL_R_B, ppsMap);
    expect(trailRB.flags & NalFlags.IsBSlice).not.toBe(0);
    expect(trailRB.flags & NalFlags.Disposable).toBe(0);

    // 4. TRAIL_N B-slice -> IsBSlice=1, Disposable=1
    const trailNB = scanNalFast("h265", H265_TRAIL_N_B, ppsMap);
    expect(trailNB.flags & NalFlags.IsBSlice).not.toBe(0);
    expect(trailNB.flags & NalFlags.Disposable).not.toBe(0);

    // 5. All non-reference HEVC sub-layer types (0, 2, 4, 6, 8) vs reference types (1, 3, 5, 7, 9)
    // Header payload byte 0xc0 = 1 (first_slice=1) + 1 (ue(0) ppsId=0) + padding.
    for (const nonRefType of [0, 2, 4, 6, 8]) {
      const pkt = new Uint8Array([0x00, 0x00, 0x01, nonRefType << 1, 0x01, 0xc0]);
      expect(scanNalFast("h265", pkt).flags & NalFlags.Disposable).not.toBe(0);
    }
    for (const refType of [1, 3, 5, 7, 9]) {
      const pkt = new Uint8Array([0x00, 0x00, 0x01, refType << 1, 0x01, 0xc0]);
      expect(scanNalFast("h265", pkt).flags & NalFlags.Disposable).toBe(0);
    }

    // 6. Multi-slice with trailing IDR (H265.test.ts parity)
    const multiSliceWithTrailingIdr = new Uint8Array([
      0x00, 0x00, 0x01, 0x02, 0x01, 0xc0, 0x00, 0x00, 0x01, 0x28, 0x01, 0xe0,
    ]);
    const trailing = scanNalFast("h265", multiSliceWithTrailingIdr);
    expect(trailing.flags & NalFlags.Keyframe).not.toBe(0);
    expect(trailing.flags & NalFlags.Disposable).toBe(0);
  });

  it("handles empty, non-AnnexB, and malformed buffers safely", () => {
    expect(scanNalFast("h264", new Uint8Array(0))).toEqual({
      flags: NalFlags.None,
      spsOffset: -1,
      spsLength: 0,
      hasBFrames: undefined,
    });
    expect(scanNalFast("h264", new Uint8Array([0x01, 0x65, 0x88, 0x84])).flags).toBe(NalFlags.None);

    // Trailing start code without payload -> Malformed
    const trailingStartCode = new Uint8Array([...H264_NON_LL_SPS_IDR, 0x00, 0x00, 0x01]);
    expect(scanNalFast("h264", trailingStartCode).flags & NalFlags.Malformed).not.toBe(0);

    // Parameter set only (0 VCL slices) -> Malformed (and not Disposable)
    const spsOnly = new Uint8Array([0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x0a, 0xf8, 0x41, 0xa2]);
    const spsOnlyRes = scanNalFast("h264", spsOnly);
    expect(spsOnlyRes.flags & NalFlags.HasSps).not.toBe(0);
    expect(spsOnlyRes.flags & NalFlags.Malformed).not.toBe(0);
    expect(spsOnlyRes.flags & NalFlags.Disposable).toBe(0);
  });

  it("handles non-zero byteOffset subarray views and HEVC unknownSlice classification accurately", () => {
    // Non-zero byteOffset subarray view for H.264
    const padded = new Uint8Array(12 + H264_NON_LL_SPS_IDR.length + 7);
    padded.fill(0xaa);
    padded.set(H264_NON_LL_SPS_IDR, 12);
    const subView = padded.subarray(12, 12 + H264_NON_LL_SPS_IDR.length);
    expect(subView.byteOffset).toBe(12);
    const h264Sub = scanNalFast("h264", subView);
    expect(h264Sub.flags & NalFlags.Keyframe).not.toBe(0);
    expect(h264Sub.flags & NalFlags.MayNeedSpsRewrite).not.toBe(0);
    expect(h264Sub.spsOffset).toBe(3);
    expect(h264Sub.spsLength).toBe(7);

    // Non-zero byteOffset subarray view for H.265 without PPS -> unknownSlice=true
    const paddedHevc = new Uint8Array(9 + H265_TRAIL_R_P.length + 5);
    paddedHevc.set(H265_TRAIL_R_P, 9);
    const hevcSub = paddedHevc.subarray(9, 9 + H265_TRAIL_R_P.length);
    const unknownNoPps = scanNalFast("h265", hevcSub, new Map());
    expect(unknownNoPps.unknownSlice).toBe(true);
    expect(unknownNoPps.flags & NalFlags.IsBSlice).toBe(0);

    // Dependent non-first HEVC slice (first_slice_segment_in_pic_flag = 0) -> unknownSlice=true
    const dependentSlice = new Uint8Array([0x00, 0x00, 0x01, 0x02, 0x01, 0x00, 0x80]);
    const ppsMap = new Map<number, number>([[0, 0]]);
    expect(scanNalFast("h265", dependentSlice, ppsMap).unknownSlice).toBe(true);
  });

  it("stops at the first VCL slice header when stopAtFirstVclOverBytes is set on >512B packets while still parsing leading VPS/SPS/PPS", () => {
    const payloadPad = new Uint8Array(1024).fill(0xab);
    // Append a trailing malformed start code at the tail of the large payload to prove the
    // scanner stopped at the first VCL slice header without scanning the tail payload!
    payloadPad[payloadPad.length - 3] = 0x00;
    payloadPad[payloadPad.length - 2] = 0x00;
    payloadPad[payloadPad.length - 1] = 0x01;

    // 1. Large H.264 IDR with leading SPS + PPS
    const largeH264Idr = new Uint8Array(H264_NON_LL_SPS_IDR.length + payloadPad.length);
    largeH264Idr.set(H264_NON_LL_SPS_IDR, 0);
    largeH264Idr.set(payloadPad, H264_NON_LL_SPS_IDR.length);
    const idrFast = scanNalFast("h264", largeH264Idr, undefined, {
      stopAtFirstVclOverBytes: 512,
    });
    expect(idrFast.flags & NalFlags.Keyframe).not.toBe(0);
    expect(idrFast.flags & NalFlags.HasSps).not.toBe(0);
    expect(idrFast.flags & NalFlags.HasPps).not.toBe(0);
    expect(idrFast.flags & NalFlags.MayNeedSpsRewrite).not.toBe(0);
    expect(idrFast.flags & NalFlags.Malformed).toBe(0);
    expect(idrFast.spsOffset).toBe(3);
    expect(idrFast.spsLength).toBe(7);

    // Full scan without option still sees the trailing malformed start code
    expect(scanNalFast("h264", largeH264Idr).flags & NalFlags.Malformed).not.toBe(0);

    // 2. Large H.264 reference P-slice
    const largeH264P = new Uint8Array(H264_REF_P.length + payloadPad.length);
    largeH264P.set(H264_REF_P, 0);
    largeH264P.set(payloadPad, H264_REF_P.length);
    const pFast = scanNalFast("h264", largeH264P, undefined, { stopAtFirstVclOverBytes: 512 });
    expect(pFast.flags & NalFlags.AnnexB).not.toBe(0);
    expect(pFast.flags & NalFlags.Keyframe).toBe(0);
    expect(pFast.flags & NalFlags.Disposable).toBe(0);
    expect(pFast.flags & NalFlags.IsBSlice).toBe(0);
    expect(pFast.flags & NalFlags.Malformed).toBe(0);

    // 3. Large H.264 disposable non-reference B-slice
    const largeH264DispB = new Uint8Array(H264_DISPOSABLE_B.length + payloadPad.length);
    largeH264DispB.set(H264_DISPOSABLE_B, 0);
    largeH264DispB.set(payloadPad, H264_DISPOSABLE_B.length);
    const dispBFast = scanNalFast("h264", largeH264DispB, undefined, {
      stopAtFirstVclOverBytes: 512,
    });
    expect(dispBFast.flags & NalFlags.Disposable).not.toBe(0);
    expect(dispBFast.flags & NalFlags.IsBSlice).not.toBe(0);
    expect(dispBFast.flags & NalFlags.Malformed).toBe(0);

    // 4. Large H.265 keyframe with leading AUD + VPS + SPS + PPS
    const ppsMap = new Map<number, number>();
    const largeH265Key = new Uint8Array(H265_BFRAME_KEY.length + payloadPad.length);
    largeH265Key.set(H265_BFRAME_KEY, 0);
    largeH265Key.set(payloadPad, H265_BFRAME_KEY.length);
    const hevcKeyFast = scanNalFast("h265", largeH265Key, ppsMap, {
      stopAtFirstVclOverBytes: 512,
    });
    expect(hevcKeyFast.flags & NalFlags.Keyframe).not.toBe(0);
    expect(hevcKeyFast.flags & NalFlags.HasVps).not.toBe(0);
    expect(hevcKeyFast.flags & NalFlags.HasSps).not.toBe(0);
    expect(hevcKeyFast.flags & NalFlags.HasPps).not.toBe(0);
    expect(hevcKeyFast.hasBFrames).toBe(true);
    expect(hevcKeyFast.flags & NalFlags.Malformed).toBe(0);
    expect(ppsMap.size).toBeGreaterThan(0);

    // 5. Large H.265 TRAIL_N disposable B-slice
    const largeH265TrailN = new Uint8Array(H265_TRAIL_N_B.length + payloadPad.length);
    largeH265TrailN.set(H265_TRAIL_N_B, 0);
    largeH265TrailN.set(payloadPad, H265_TRAIL_N_B.length);
    const hevcDispFast = scanNalFast("h265", largeH265TrailN, ppsMap, {
      stopAtFirstVclOverBytes: 512,
    });
    expect(hevcDispFast.flags & NalFlags.Disposable).not.toBe(0);
    expect(hevcDispFast.flags & NalFlags.IsBSlice).not.toBe(0);
    expect(hevcDispFast.flags & NalFlags.Malformed).toBe(0);
  });
});
