// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { H264, H264NaluType } from "./H264";
import { SPS } from "./SPS";
import { BitstreamWriter } from "../h26x/Bitstream";

const SAMPLE_SPS_FRAME = new Uint8Array([
  0x00, 0x00, 0x01, 0x67, 0x64, 0x0, 0x1e, 0xac, 0xb2, 0x1, 0x40, 0x5f, 0xf2, 0xe0, 0x2d, 0x40,
  0x40, 0x40, 0x50, 0x0, 0x0, 0x3, 0x0, 0x10, 0x0, 0x0, 0x3, 0x3, 0x20, 0xf1, 0x62, 0xe4, 0x80,
]);

const SAMPLE_SPS_IDR_FRAME = new Uint8Array([
  ...SAMPLE_SPS_FRAME,
  0x00,
  0x00,
  0x01,
  0x65,
  0x88,
  0x84,
  0x21,
]);

const SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME = new Uint8Array([
  0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x0a, 0xf8, 0x41, 0xa2, 0x00, 0x00, 0x01, 0x65, 0x88,
]);

function writeBytesWithBitstreamWriter(input: number[]): Uint8Array {
  const buffer = new Uint8Array(input.length * 2);
  const writer = new BitstreamWriter(buffer);
  for (const byte of input) {
    writer.u_8(byte);
  }
  writer.finish();
  return buffer.subarray(0, writer.bytesWritten());
}

function containsUnescapedStartCodeLikeSequence(data: Uint8Array): boolean {
  for (let i = 0; i <= data.length - 3; i++) {
    if (data[i] === 0x00 && data[i + 1] === 0x00 && data[i + 2]! <= 0x02) {
      return true;
    }
  }
  return false;
}

function createScalingMatrixSpsNalu(): { nalu: Uint8Array; list0: number[]; list1: number[] } {
  const list0 = new Array<number>(16).fill(0);
  const list1 = Array.from({ length: 16 }, (_, index) => (index % 2 === 0 ? 1 : -1));
  const buffer = new Uint8Array(128);
  const writer = new BitstreamWriter(buffer);

  writer.u_1(0);
  writer.u_2(3);
  writer.u(5, 7);
  writer.u_8(100);
  writer.u_1(0);
  writer.u_1(0);
  writer.u_1(0);
  writer.u_1(0);
  writer.u_1(0);
  writer.u_1(0);
  writer.u_2(0);
  writer.u_8(30);
  writer.ue_v(0);

  writer.ue_v(1);
  writer.ue_v(0);
  writer.ue_v(0);
  writer.u_1(0);
  writer.u_1(1);
  writer.u_1(1);
  for (const deltaScale of list0) {
    writer.se_v(deltaScale);
  }
  writer.u_1(1);
  for (const deltaScale of list1) {
    writer.se_v(deltaScale);
  }
  for (let i = 2; i < 8; i++) {
    writer.u_1(0);
  }

  writer.ue_v(0);
  writer.ue_v(0);
  writer.ue_v(0);
  writer.ue_v(1);
  writer.u_1(0);
  writer.ue_v(7);
  writer.ue_v(5);
  writer.u_1(1);
  writer.u_1(1);
  writer.u_1(0);
  writer.u_1(0);
  writer.u_1(1);
  writer.finish();

  return { nalu: buffer.subarray(0, writer.bytesWritten()), list0, list1 };
}

describe("H264", () => {
  it("FindNextStartCode", () => {
    const NALU1 = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x02, 0x03]);

    expect(H264.FindNextStartCode(NALU1, 0)).toBe(0);
    expect(H264.FindNextStartCode(NALU1, 1)).toBe(1);
    expect(H264.FindNextStartCode(NALU1, 2)).toBe(6);
    expect(H264.FindNextStartCode(NALU1, 3)).toBe(6);
    expect(H264.FindNextStartCode(NALU1, 4)).toBe(6);
    expect(H264.FindNextStartCode(NALU1, 5)).toBe(6);
    expect(H264.FindNextStartCode(NALU1, 6)).toBe(6);
    expect(H264.FindNextStartCode(NALU1, 7)).toBe(6);

    const NALU2 = new Uint8Array([
      0x00, 0x01, 0x03, 0x0a, 0x00, 0x00, 0x01, 0x0b, 0x0c, 0x00, 0x00, 0x00, 0x01, 0x0d,
    ]);
    expect(H264.FindNextStartCode(NALU2, 0)).toBe(4);
    expect(H264.FindNextStartCode(NALU2, 1)).toBe(4);
    expect(H264.FindNextStartCode(NALU2, 2)).toBe(4);
    expect(H264.FindNextStartCode(NALU2, 3)).toBe(4);
    expect(H264.FindNextStartCode(NALU2, 4)).toBe(4);
    expect(H264.FindNextStartCode(NALU2, 5)).toBe(9);
    expect(H264.FindNextStartCode(NALU2, 6)).toBe(9);
    expect(H264.FindNextStartCode(NALU2, 7)).toBe(9);
    expect(H264.FindNextStartCode(NALU2, 8)).toBe(9);
    expect(H264.FindNextStartCode(NALU2, 9)).toBe(9);
    expect(H264.FindNextStartCode(NALU2, 10)).toBe(10);
    expect(H264.FindNextStartCode(NALU2, 11)).toBe(14);
    expect(H264.FindNextStartCode(NALU2, 12)).toBe(14);
    expect(H264.FindNextStartCode(NALU2, 13)).toBe(14);
    expect(H264.FindNextStartCode(NALU2, 14)).toBe(14);
    expect(H264.FindNextStartCode(NALU2, 15)).toBe(14);
  });

  it("FindNextStartCodeEnd", () => {
    const NALU1 = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x02, 0x03]);

    expect(H264.FindNextStartCodeEnd(NALU1, 0)).toBe(0 + 4);
    expect(H264.FindNextStartCodeEnd(NALU1, 1)).toBe(1 + 3);
    expect(H264.FindNextStartCodeEnd(NALU1, 2)).toBe(6);
    expect(H264.FindNextStartCodeEnd(NALU1, 3)).toBe(6);
    expect(H264.FindNextStartCodeEnd(NALU1, 4)).toBe(6);
    expect(H264.FindNextStartCodeEnd(NALU1, 5)).toBe(6);
    expect(H264.FindNextStartCodeEnd(NALU1, 6)).toBe(6);
    expect(H264.FindNextStartCodeEnd(NALU1, 7)).toBe(6);

    const NALU2 = new Uint8Array([
      0x00, 0x01, 0x03, 0x0a, 0x00, 0x00, 0x01, 0x0b, 0x0c, 0x00, 0x00, 0x00, 0x01, 0x0d,
    ]);
    expect(H264.FindNextStartCodeEnd(NALU2, 0)).toBe(4 + 3);
    expect(H264.FindNextStartCodeEnd(NALU2, 1)).toBe(4 + 3);
    expect(H264.FindNextStartCodeEnd(NALU2, 2)).toBe(4 + 3);
    expect(H264.FindNextStartCodeEnd(NALU2, 3)).toBe(4 + 3);
    expect(H264.FindNextStartCodeEnd(NALU2, 4)).toBe(4 + 3);
    expect(H264.FindNextStartCodeEnd(NALU2, 5)).toBe(9 + 4);
    expect(H264.FindNextStartCodeEnd(NALU2, 6)).toBe(9 + 4);
    expect(H264.FindNextStartCodeEnd(NALU2, 7)).toBe(9 + 4);
    expect(H264.FindNextStartCodeEnd(NALU2, 8)).toBe(9 + 4);
    expect(H264.FindNextStartCodeEnd(NALU2, 9)).toBe(9 + 4);
    expect(H264.FindNextStartCodeEnd(NALU2, 10)).toBe(10 + 3);
    expect(H264.FindNextStartCodeEnd(NALU2, 11)).toBe(14);
    expect(H264.FindNextStartCodeEnd(NALU2, 12)).toBe(14);
    expect(H264.FindNextStartCodeEnd(NALU2, 13)).toBe(14);
    expect(H264.FindNextStartCodeEnd(NALU2, 14)).toBe(14);
    expect(H264.FindNextStartCodeEnd(NALU2, 15)).toBe(14);
  });

  it("GetFirstNALUOfType", () => {
    const INPUT = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x0a, 0xf8, 0x41, 0xa2, 0x00, 0x00, 0x00, 0x01,
      0xff,
    ]);

    const nalu = H264.GetFirstNALUOfType(INPUT, 7); // SPS
    expect(nalu).not.toBeUndefined();
    expect(nalu!.byteLength).toBe(7);
    expect(nalu![0]).toBe(0x67);
  });

  it("GetFirstNALUOfType with boxSize of AnnexB undefined", () => {
    const INPUT = new Uint8Array([0x00]);

    const nalu = H264.GetFirstNALUOfType(INPUT, 7); // SPS
    expect(nalu).toBeUndefined();
  });

  it("ParseDecoderConfig", () => {
    const NALU = new Uint8Array([
      0x00, 0x00, 0x01, 0x67, 0x64, 0x0, 0x1e, 0xac, 0xb2, 0x1, 0x40, 0x5f, 0xf2, 0xe0, 0x2d, 0x40,
      0x40, 0x40, 0x50, 0x0, 0x0, 0x3, 0x0, 0x10, 0x0, 0x0, 0x3, 0x3, 0x20, 0xf1, 0x62, 0xe4, 0x80,
    ]);
    const decoderConfig = H264.ParseDecoderConfig(NALU);
    expect(decoderConfig).toEqual({
      codec: "avc1.64001E",
      codedWidth: 640,
      codedHeight: 368,
    });
  });

  it("ParseDecoderConfig with spsData undefined", () => {
    const NALU = new Uint8Array([0x00]);
    const decoderConfig = H264.ParseDecoderConfig(NALU);
    expect(decoderConfig).toBeUndefined();
  });

  it("ParseDecoderConfig with nal_unit_type not being SPS", () => {
    const NALU = new Uint8Array([
      0x00, 0x00, 0x01, 0x67, 0x64, 0x0, 0x1e, 0xac, 0xb2, 0x1, 0x40, 0x5f, 0xf2, 0xe0, 0x2d, 0x40,
      0x40, 0x40, 0x50, 0x0, 0x0, 0x3, 0x0, 0x10, 0x0, 0x0, 0x3, 0x3, 0x20, 0xf1, 0x62, 0xe4, 0x80,
    ]);
    NALU[0] = 0x67; // Change the nal_unit_type to something other than SPS
    const decoderConfig = H264.ParseDecoderConfig(NALU);
    expect(decoderConfig).toBeUndefined();
  });

  it("IsAnnexB", () => {
    const annexBData = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67]);
    const nonAnnexBData = new Uint8Array([0x01, 0x67, 0x42, 0x00]);

    expect(H264.IsAnnexB(annexBData)).toBe(true);
    expect(H264.IsAnnexB(nonAnnexBData)).toBe(false);
  });

  it("AnnexBBoxSize", () => {
    const annexB3Bytes = new Uint8Array([0x00, 0x00, 0x01, 0x67]);
    const annexB4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67]);
    const invalidData = new Uint8Array([0x01, 0x67, 0x42]);

    expect(H264.AnnexBBoxSize(annexB3Bytes)).toBe(3);
    expect(H264.AnnexBBoxSize(annexB4Bytes)).toBe(4);
    expect(H264.AnnexBBoxSize(invalidData)).toBeUndefined();
  });

  it("IsKeyframe", () => {
    const keyframeData = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0x00, 0x00, 0x00, 0x01, 0x41,
    ]); // IDR NALU
    const nonKeyframeData = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x61, 0x88, 0x84, 0x21]); // Non-IDR NALU

    expect(H264.IsKeyframe(keyframeData)).toBe(true);
    expect(H264.IsKeyframe(nonKeyframeData)).toBe(false);
  });

  it("IsKeyframe, but box size of annexB is undefined", () => {
    const keyframeData = new Uint8Array([0x00]); // data length < 5

    expect(H264.IsKeyframe(keyframeData)).toBe(false);
  });

  it("GetFrameInfo identifies keyframes, SPS, delta frames, and non-AnnexB data", () => {
    expect(
      H264.GetFrameInfo(
        new Uint8Array([
          0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0x00, 0x00, 0x00, 0x01, 0x41,
        ]),
      ),
    ).toEqual({ isKeyFrame: true, mayNeedRewrite: true });
    expect(H264.GetFrameInfo(SAMPLE_SPS_FRAME)).toEqual({
      isKeyFrame: false,
      mayNeedRewrite: true,
    });
    expect(H264.GetFrameInfo(new Uint8Array([0x00, 0x00, 0x01, 0x41, 0x88]))).toEqual({
      isKeyFrame: false,
      mayNeedRewrite: false,
    });
    expect(H264.GetFrameInfo(new Uint8Array([0x01, 0x67, 0x42, 0x00]))).toEqual({
      isKeyFrame: false,
      mayNeedRewrite: false,
    });
  });

  it("HasBFrames reads the SPS frame reordering declaration", () => {
    const spsData = H264.GetFirstNALUOfType(SAMPLE_SPS_FRAME, H264NaluType.SPS)!;
    const sps = new SPS(spsData);
    sps.max_num_reorder_frames = 1;
    const buffer = new Uint8Array(256);
    const writer = new BitstreamWriter(buffer);
    sps.writeToBitstream(writer);
    writer.finish();
    const frame = new Uint8Array([0x00, 0x00, 0x01, ...buffer.subarray(0, writer.bytesWritten())]);

    expect(H264.HasBFrames(frame)).toBe(true);
    expect(H264.HasBFrames(new Uint8Array([0x00, 0x00, 0x01, 0x65, 0x88]))).toBeUndefined();
  });

  it("BitstreamWriter inserts emulation prevention bytes for dangerous byte sequences", () => {
    expect(writeBytesWithBitstreamWriter([0x00, 0x00, 0x00])).toEqual(
      new Uint8Array([0x00, 0x00, 0x03, 0x00]),
    );
    expect(writeBytesWithBitstreamWriter([0x00, 0x00, 0x01])).toEqual(
      new Uint8Array([0x00, 0x00, 0x03, 0x01]),
    );
    expect(writeBytesWithBitstreamWriter([0x00, 0x00, 0x02])).toEqual(
      new Uint8Array([0x00, 0x00, 0x03, 0x02]),
    );
    expect(writeBytesWithBitstreamWriter([0x00, 0x00, 0x03])).toEqual(
      new Uint8Array([0x00, 0x00, 0x03, 0x03]),
    );
    expect(writeBytesWithBitstreamWriter([0x00, 0x00, 0x00, 0x00, 0x01])).toEqual(
      new Uint8Array([0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x01]),
    );
  });

  it("RewriteForLowLatencyDecoding rewrites SPS bitstream restriction fields", () => {
    const rewritten = H264.RewriteForLowLatencyDecoding(SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME);
    expect(rewritten).toBeDefined();

    const decoderConfig = H264.ParseDecoderConfig(rewritten!);
    expect(decoderConfig).toEqual({
      codec: "avc1.42000A",
      codedWidth: 128,
      codedHeight: 96,
    });
    expect(H264.GetFirstNALUOfType(rewritten!, H264NaluType.IDR)?.[0]).toBe(0x65);

    const spsData = H264.GetFirstNALUOfType(rewritten!, H264NaluType.SPS);
    expect(spsData).toBeDefined();
    expect(containsUnescapedStartCodeLikeSequence(spsData!)).toBe(false);
    const sps = new SPS(spsData!);
    expect(sps.vui_parameters_present_flag).toBe(1);
    expect(sps.bitstream_restriction_flag).toBe(1);
    expect(sps.max_num_reorder_frames).toBe(0);
    expect(sps.max_dec_frame_buffering).toBe(sps.max_num_ref_frames);
  });

  it("RewriteForLowLatencyDecoding preserves SPS scaling lists and IDR NALU", () => {
    const { nalu, list0, list1 } = createScalingMatrixSpsNalu();
    const frame = new Uint8Array([0x00, 0x00, 0x01, ...nalu, 0x00, 0x00, 0x01, 0x65, 0x88]);

    const rewritten = H264.RewriteForLowLatencyDecoding(frame);

    expect(rewritten).toBeDefined();
    expect(H264.GetFirstNALUOfType(rewritten!, H264NaluType.IDR)?.[0]).toBe(0x65);
    const spsData = H264.GetFirstNALUOfType(rewritten!, H264NaluType.SPS);
    expect(spsData).toBeDefined();
    const sps = new SPS(spsData!);
    expect(sps.seq_scaling_list_present_flag).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
    expect(sps.seq_scaling_list?.[0]).toEqual(list0);
    expect(sps.seq_scaling_list?.[1]).toEqual(list1);
    expect(sps.bitstream_restriction_flag).toBe(1);
    expect(sps.max_num_reorder_frames).toBe(0);
    expect(sps.max_dec_frame_buffering).toBe(sps.max_num_ref_frames);
  });

  it("RewriteForLowLatencyDecoding returns undefined for already low-latency SPS", () => {
    const rewritten = H264.RewriteForLowLatencyDecoding(SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME);
    expect(rewritten).toBeDefined();

    expect(H264.RewriteForLowLatencyDecoding(rewritten!)).toBeUndefined();
    expect(H264.RewriteForLowLatencyDecoding(SAMPLE_SPS_IDR_FRAME)).toBeUndefined();
  });

  it("GetFrameInfo scans past a non-IDR slice to detect trailing SPS or IDR NALUs", () => {
    const multiSliceWithTrailingIdr = new Uint8Array([
      0x00, 0x00, 0x01, 0x41, 0x9a, 0x00, 0x00, 0x01, 0x65, 0x88,
    ]);
    expect(H264.GetFrameInfo(multiSliceWithTrailingIdr)).toEqual({
      isKeyFrame: true,
      mayNeedRewrite: true,
    });

    const multiSliceWithTrailingSps = new Uint8Array([
      0x00,
      0x00,
      0x01,
      0x41,
      0x9a,
      ...SAMPLE_SPS_FRAME,
    ]);
    expect(H264.GetFrameInfo(multiSliceWithTrailingSps)).toEqual({
      isKeyFrame: false,
      mayNeedRewrite: true,
    });
  });

  it("caches SPS analysis safely across mutated buffers, sliced views, caller mutations, and LRU eviction", () => {
    // 1. Caller mutating returned rewritten frame must not corrupt the cached SPS bytes.
    const first = H264.RewriteForLowLatencyDecoding(SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME);
    expect(first).toBeDefined();
    const expectedSnapshot = first!.slice();
    first!.fill(0xff);

    const second = H264.RewriteForLowLatencyDecoding(SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME);
    expect(second).toEqual(expectedSnapshot);

    // 2. Reusing/mutating the same input Uint8Array buffer must reflect the new bytes.
    const mutableBuf = new Uint8Array(256);
    const spsData = H264.GetFirstNALUOfType(SAMPLE_SPS_FRAME, H264NaluType.SPS)!;
    const spsReorder0 = new SPS(spsData);
    spsReorder0.max_num_reorder_frames = 0;
    const raw0 = new Uint8Array(256);
    const writer0 = new BitstreamWriter(raw0);
    spsReorder0.writeToBitstream(writer0);
    writer0.finish();
    const frame0Bytes = raw0.subarray(0, writer0.bytesWritten());

    mutableBuf.set([0x00, 0x00, 0x01], 0);
    mutableBuf.set(frame0Bytes, 3);
    const view0 = mutableBuf.subarray(0, 3 + frame0Bytes.length);
    expect(H264.HasBFrames(view0)).toBe(false);

    const spsReorder2 = new SPS(spsData);
    spsReorder2.max_num_reorder_frames = 2;
    const raw2 = new Uint8Array(256);
    const writer2 = new BitstreamWriter(raw2);
    spsReorder2.writeToBitstream(writer2);
    writer2.finish();
    const frame2Bytes = raw2.subarray(0, writer2.bytesWritten());

    mutableBuf.set([0x00, 0x00, 0x01], 0);
    mutableBuf.set(frame2Bytes, 3);
    const view2 = mutableBuf.subarray(0, 3 + frame2Bytes.length);
    expect(H264.HasBFrames(view2)).toBe(true);

    // 3. Sliced view with non-zero byteOffset matches un-sliced frame.
    const padded = new Uint8Array(10 + SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME.length + 5);
    padded.set(SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME, 10);
    const sliced = padded.subarray(10, 10 + SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME.length);
    expect(H264.RewriteForLowLatencyDecoding(sliced)).toEqual(expectedSnapshot);

    // 4. LRU eviction (>16 distinct SPS entries) stays accurate and bounded.
    for (let id = 0; id < 20; id++) {
      const spsVariant = new SPS(spsData);
      spsVariant.seq_parameter_set_id = id;
      spsVariant.max_num_reorder_frames = id % 2 === 0 ? 0 : 1;
      const out = new Uint8Array(256);
      const writer = new BitstreamWriter(out);
      spsVariant.writeToBitstream(writer);
      writer.finish();
      const variantFrame = new Uint8Array([
        0x00,
        0x00,
        0x01,
        ...out.subarray(0, writer.bytesWritten()),
      ]);
      expect(H264.HasBFrames(variantFrame)).toBe(id % 2 === 1);
    }
    // Re-querying an evicted entry still produces exact rewritten bytes.
    expect(H264.RewriteForLowLatencyDecoding(SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME)).toEqual(
      expectedSnapshot,
    );
  });

  it("skips low-latency SPS rewrite when SPS declares B-frame reordering and returns exact-sized buffers when rewriting", () => {
    // 1. SPS declaring max_num_reorder_frames = 2 MUST NOT be rewritten to 0.
    const spsData = H264.GetFirstNALUOfType(SAMPLE_SPS_FRAME, H264NaluType.SPS)!;
    const bFrameSps = new SPS(spsData);
    bFrameSps.vui_parameters_present_flag = 1;
    bFrameSps.bitstream_restriction_flag = 1;
    bFrameSps.max_num_reorder_frames = 2;
    bFrameSps.max_dec_frame_buffering = 4;
    const rawSps = new Uint8Array(256);
    const writer = new BitstreamWriter(rawSps);
    bFrameSps.writeToBitstream(writer);
    writer.finish();
    const bFrameKey = new Uint8Array([
      0x00,
      0x00,
      0x01,
      ...rawSps.subarray(0, writer.bytesWritten()),
      0x00,
      0x00,
      0x01,
      0x65,
      0x88,
    ]);
    expect(H264.HasBFrames(bFrameKey)).toBe(true);
    expect(H264.RewriteForLowLatencyDecoding(bFrameKey)).toBeUndefined();

    // 2. Single-SPS rewrite returns exact-sized Uint8Array (zero-copy transferable).
    const rewritten = H264.RewriteForLowLatencyDecoding(SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME);
    expect(rewritten).toBeDefined();
    expect(rewritten!.byteOffset).toBe(0);
    expect(rewritten!.byteLength).toBe(rewritten!.buffer.byteLength);

    // 3. Duplicate-SPS rewrite removes duplicate and still returns exact-sized Uint8Array.
    const duplicateSpsFrame = new Uint8Array([
      ...SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME.subarray(0, 10),
      ...SAMPLE_NON_LOW_LATENCY_SPS_IDR_FRAME,
    ]);
    const rewrittenDup = H264.RewriteForLowLatencyDecoding(duplicateSpsFrame);
    expect(rewrittenDup).toBeDefined();
    expect(rewrittenDup!.byteOffset).toBe(0);
    expect(rewrittenDup!.byteLength).toBe(rewrittenDup!.buffer.byteLength);
    expect(rewrittenDup).toEqual(rewritten);
  });
});
