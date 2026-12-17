use std::path::PathBuf;

use win_layer1::ai::{
    load_sherpa_api, ImageFrame, MobileSam, MobileSamConfig, OmniParserConfig, OmniParserDetector,
    OnnxRuntimeConfig, OnnxRuntimeHost, PixelFormat, PointPrompt, SherpaAsrConfig,
    SherpaStreamingAsr,
};

fn usage() -> ! {
    eprintln!(
        "usage: ai_smoke [--onnxruntime <onnxruntime.dll>] [--device-id <n>] [--image <image.(png|jpg)> --mobilesam-encoder <mobile_sam_image_encoder.onnx> --mobilesam-decoder <sam_mask_decoder_single.onnx>] [--image <image.(png|jpg)> --omniparser-model <omniparser_icon_detect.onnx>] [--sherpa-library <sherpa-onnx-c-api.dll> --asr-encoder <encoder.onnx> --asr-decoder <decoder.onnx> --asr-joiner <joiner.onnx> --asr-tokens <tokens.txt> [--asr-provider <cpu|directml>] [--asr-wav <speech.wav>]]"
    );
    std::process::exit(2);
}

fn path_arg(args: &[String], name: &str) -> Option<PathBuf> {
    args.windows(2)
        .find(|pair| pair[0] == name)
        .map(|pair| PathBuf::from(&pair[1]))
}

fn required_path(args: &[String], name: &str) -> PathBuf {
    path_arg(args, name).unwrap_or_else(|| usage())
}

fn read_wav_mono_f32(
    path: &std::path::Path,
) -> Result<(Vec<f32>, u32), Box<dyn std::error::Error>> {
    let mut reader = hound::WavReader::open(path)?;
    let spec = reader.spec();
    let channels = spec.channels.max(1) as usize;
    let mut frames: Vec<Vec<f32>> = Vec::new();
    match spec.sample_format {
        hound::SampleFormat::Int => {
            let scale = if spec.bits_per_sample <= 16 {
                32768.0
            } else {
                2_147_483_648.0
            };
            let mut frame = Vec::with_capacity(channels);
            for sample in reader.samples::<i32>() {
                frame.push((sample? as f32 / scale).clamp(-1.0, 1.0));
                if frame.len() == channels {
                    frames.push(std::mem::take(&mut frame));
                }
            }
        }
        hound::SampleFormat::Float => {
            let mut frame = Vec::with_capacity(channels);
            for sample in reader.samples::<f32>() {
                frame.push((sample?).clamp(-1.0, 1.0));
                if frame.len() == channels {
                    frames.push(std::mem::take(&mut frame));
                }
            }
        }
    }
    let mono = frames
        .iter()
        .map(|frame| frame.iter().copied().sum::<f32>() / frame.len().max(1) as f32)
        .collect();
    Ok((mono, spec.sample_rate))
}

fn resample_linear(samples: &[f32], from_rate: u32, to_rate: u32) -> Vec<f32> {
    if from_rate == to_rate || samples.len() < 2 {
        return samples.to_vec();
    }
    let out_len = ((samples.len() as u64 * to_rate as u64) / from_rate as u64).max(1) as usize;
    (0..out_len)
        .map(|index| {
            let source = index as f64 * from_rate as f64 / to_rate as f64;
            let base = source.floor() as usize;
            let frac = (source - base as f64) as f32;
            let a = samples[base.min(samples.len() - 1)];
            let b = samples[(base + 1).min(samples.len() - 1)];
            a + (b - a) * frac
        })
        .collect()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        usage();
    }

    let device_id = path_arg(&args, "--device-id")
        .and_then(|value| value.to_string_lossy().parse::<i32>().ok());
    let mobilesam_paths = match (
        path_arg(&args, "--mobilesam-encoder"),
        path_arg(&args, "--mobilesam-decoder"),
    ) {
        (Some(encoder_path), Some(decoder_path)) => Some((encoder_path, decoder_path)),
        (None, None) => None,
        _ => return Err("--mobilesam-encoder and --mobilesam-decoder must be provided together".into()),
    };
    let omniparser_model = path_arg(&args, "--omniparser-model");
    let vision_requested = mobilesam_paths.is_some() || omniparser_model.is_some();

    if vision_requested {
        let runtime = OnnxRuntimeHost::create(&OnnxRuntimeConfig {
            library_path: path_arg(&args, "--onnxruntime"),
            device_id,
        })?;
        println!("onnxruntime: loaded");
        let image_path = path_arg(&args, "--image")
            .ok_or("--image is required for MobileSAM/OmniParser smoke tests")?;
        let image = image::open(&image_path)?.to_rgb8();
        let frame = ImageFrame {
            width: image.width(),
            height: image.height(),
            format: PixelFormat::Rgb8,
            pixels: image.as_raw(),
        };

        if let Some((encoder_path, decoder_path)) = mobilesam_paths {
            let mut sam = MobileSam::create(
                &runtime,
                MobileSamConfig {
                    encoder_path,
                    decoder_path,
                    ..MobileSamConfig::default()
                },
            )?;
            let embedding = sam.encode_image(frame)?;
            let mask = sam.segment_point(
                &embedding,
                PointPrompt {
                    x: image.width() as f32 * 0.5,
                    y: image.height() as f32 * 0.5,
                },
            )?;
            let positive = mask
                .probabilities
                .iter()
                .filter(|value| **value >= 0.0)
                .count();
            println!(
                "mobilesam: mask={}x{} positive_ratio={:.4} predicted_iou={:.4}",
                mask.width,
                mask.height,
                positive as f32 / mask.probabilities.len().max(1) as f32,
                mask.predicted_iou,
            );
        }

        if let Some(model_path) = omniparser_model {
            let mut detector = OmniParserDetector::create(
                &runtime,
                OmniParserConfig {
                    model_path,
                    ..OmniParserConfig::default()
                },
            )?;
            let elements = detector.detect(frame)?;
            println!(
                "omniparser: elements={} top={:?}",
                elements.len(),
                elements.iter().take(3).collect::<Vec<_>>()
            );
        }
    }

    if let Some(library) = path_arg(&args, "--sherpa-library") {
        let api = load_sherpa_api(library)?;
        println!(
            "sherpa: loaded version={} onnxruntime={}",
            api.version().unwrap_or_else(|| "unknown".into()),
            api.onnxruntime_version()
                .unwrap_or_else(|| "unknown".into())
        );
        let required = [
            "--asr-encoder",
            "--asr-decoder",
            "--asr-joiner",
            "--asr-tokens",
        ];
        if required.iter().all(|name| path_arg(&args, name).is_some()) {
            let mut asr = SherpaStreamingAsr::create(
                api,
                &SherpaAsrConfig {
                    encoder_path: required_path(&args, "--asr-encoder"),
                    decoder_path: required_path(&args, "--asr-decoder"),
                    joiner_path: required_path(&args, "--asr-joiner"),
                    tokens_path: required_path(&args, "--asr-tokens"),
                    provider: path_arg(&args, "--asr-provider")
                        .map(|value| value.to_string_lossy().into_owned())
                        .unwrap_or_else(|| SherpaAsrConfig::default().provider),
                    ..SherpaAsrConfig::default()
                },
            )?;
            if let Some(wav_path) = path_arg(&args, "--asr-wav") {
                let (samples, rate) = read_wav_mono_f32(&wav_path)?;
                let target_rate = 16_000;
                let samples = resample_linear(&samples, rate, target_rate);
                let mut events = Vec::new();
                for chunk in samples.chunks(1_600) {
                    events.extend(asr.push_audio(chunk)?);
                }
                events.extend(asr.finish_input()?);
                println!(
                    "sherpa-wav: rate={} samples={} deictic_events={} events={:?}",
                    rate,
                    samples.len(),
                    events.len(),
                    events
                );
            } else {
                let silence = vec![0.0f32; 1600];
                let events = asr.push_audio(&silence)?;
                println!(
                    "sherpa: recognizer created; silence push produced {} deictic events",
                    events.len()
                );
            }
        } else {
            println!("sherpa: ASR model arguments incomplete; skipped recognizer creation");
        }
    }

    println!("ai_smoke: ok");
    Ok(())
}
