// newtype GPU 16x16 Dirty-Tile & Normalized Cross-Correlation (NCC) Compute Shader
// Used by native/win-layer1 to keep 60fps scroll/zoom anchor tracking & OCR diffing
// off the CPU (< 0.4ms per 1080p frame on integrated GPUs).
//
// The frame textures are WGC BGRA8 (`DXGI_FORMAT_B8G8R8A8_UNORM`); `Load().rgb`
// therefore yields (B, G, R), so luma is computed from explicitly reordered RGB.
// Tiles that extend past the frame edge only integrate in-bounds pixels; a tile
// with fewer than 4 valid pixels is always treated as dirty (fail-closed).
// Flat tiles are compared by mean colour instead of dividing 0/0.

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
groupshared float sCount[256];

static const float FLAT_VARIANCE_EPS = 1e-4;
static const float FLAT_MEAN_EPS = 0.002;

float Luma(float3 bgr)
{
    return dot(float3(bgr.b, bgr.g, bgr.r), float3(0.2126, 0.7152, 0.0722));
}

[numthreads(16, 16, 1)]
void CSMain(uint3 groupId : SV_GroupID, uint3 localId : SV_GroupThreadID, uint localIdx : SV_GroupIndex)
{
    uint2 px = groupId.xy * 16 + localId.xy;
    bool inBounds = px.x < FrameWidth && px.y < FrameHeight;
    float p = 0.0;
    float c = 0.0;

    if (inBounds)
    {
        p = Luma(PrevFrame.Load(int3(px, 0)).rgb);
        c = Luma(CurrFrame.Load(int3(px, 0)).rgb);
    }

    sSumPrev[localIdx]   = p;
    sSumCurr[localIdx]   = c;
    sSumPrevSq[localIdx] = p * p;
    sSumCurrSq[localIdx] = c * c;
    sSumCross[localIdx]  = p * c;
    sCount[localIdx]     = inBounds ? 1.0 : 0.0;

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
            sCount[localIdx]     += sCount[localIdx + stride];
        }
        GroupMemoryBarrierWithGroupSync();
    }

    if (localIdx == 0)
    {
        float N = sCount[0];
        uint tileIndex = groupId.y * TilesX + groupId.x;
        uint wordIndex = tileIndex >> 5;
        uint bitMask   = 1u << (tileIndex & 31u);

        bool dirty;
        if (N < 4.0)
        {
            // Partial edge tile with too few valid pixels: fail-closed.
            dirty = true;
        }
        else
        {
            float meanP = sSumPrev[0] / N;
            float meanC = sSumCurr[0] / N;
            float varP  = sSumPrevSq[0] / N - meanP * meanP;
            float varC  = sSumCurrSq[0] / N - meanC * meanC;
            float cov   = sSumCross[0] / N - meanP * meanC;

            float ncc;
            if (varP <= FLAT_VARIANCE_EPS && varC <= FLAT_VARIANCE_EPS)
            {
                // Both tiles are (near-)flat: equal iff mean colours match.
                ncc = (abs(meanP - meanC) <= FLAT_MEAN_EPS) ? 1.0 : 0.0;
            }
            else if (varP <= FLAT_VARIANCE_EPS || varC <= FLAT_VARIANCE_EPS)
            {
                // One flat, one textured: never correlated.
                ncc = 0.0;
            }
            else
            {
                ncc = clamp(cov / sqrt(varP * varC), -1.0, 1.0);
            }
            dirty = ncc < NccDirtyThreshold;
        }

        if (dirty)
        {
            InterlockedOr(DirtyTileMask[wordIndex], bitMask);
        }
    }
}
