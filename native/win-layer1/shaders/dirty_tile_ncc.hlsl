// inframe GPU 16x16 Dirty-Tile & Normalized Cross-Correlation (NCC) Compute Shader
// Used by native/win-layer1 to keep 60fps scroll/zoom anchor tracking & OCR diffing
// off the CPU (< 0.4ms per 1080p frame on integrated GPUs).

Texture2D<float4> PrevFrame : register(t0);
Texture2D<float4> CurrFrame : register(t1);
RWStructuredBuffer<uint> DirtyTileMask : register(u0);

cbuffer TileParams : register(b0)
{
    uint FrameWidth;
    uint FrameHeight;
    uint TilesX;
    float NccDirtyThreshold; // e.g. 0.96 -> below this marks tile dirty
};

groupshared float sSumPrev[256];
groupshared float sSumCurr[256];
groupshared float sSumPrevSq[256];
groupshared float sSumCurrSq[256];
groupshared float sSumCross[256];

float Luma(float3 rgb)
{
    return dot(rgb, float3(0.2126, 0.7152, 0.0722));
}

[numthreads(16, 16, 1)]
void CSMain(uint3 groupId : SV_GroupID, uint3 localId : SV_GroupThreadID, uint localIdx : SV_GroupIndex)
{
    uint2 px = groupId.xy * 16 + localId.xy;
    float p = 0.0;
    float c = 0.0;

    if (px.x < FrameWidth && px.y < FrameHeight)
    {
        p = Luma(PrevFrame.Load(int3(px, 0)).rgb);
        c = Luma(CurrFrame.Load(int3(px, 0)).rgb);
    }

    sSumPrev[localIdx]   = p;
    sSumCurr[localIdx]   = c;
    sSumPrevSq[localIdx] = p * p;
    sSumCurrSq[localIdx] = c * c;
    sSumCross[localIdx]  = p * c;

    GroupMemoryBarrierWithGroupSync();

    [unroll]
    for (uint stride = 128; stride > 0; stride >>= 1)
    {
        if (localIdx < stride)
        {
            sSumPrev[localIdx]   += sSumPrev[localIdx + stride];
            sSumCurr[localIdx]   += sSumCurr[localIdx + stride];
            sSumPrevSq[localIdx] += sSumPrevSq[localIdx + stride];
            sSumCurrSq[localIdx] += sSumCurrSq[localIdx + stride];
            sSumCross[localIdx]  += sSumCross[localIdx + stride];
        }
        GroupMemoryBarrierWithGroupSync();
    }

    if (localIdx == 0)
    {
        const float N = 256.0;
        float meanP = sSumPrev[0] / N;
        float meanC = sSumCurr[0] / N;
        float varP  = max(sSumPrevSq[0] / N - meanP * meanP, 1e-6);
        float varC  = max(sSumCurrSq[0] / N - meanC * meanC, 1e-6);
        float cov   = sSumCross[0] / N - meanP * meanC;
        float ncc   = cov / sqrt(varP * varC);

        uint tileIndex = groupId.y * TilesX + groupId.x;
        uint wordIndex = tileIndex >> 5;
        uint bitMask   = 1u << (tileIndex & 31u);

        if (ncc < NccDirtyThreshold)
        {
            InterlockedOr(DirtyTileMask[wordIndex], bitMask);
        }
    }
}
