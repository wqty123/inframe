use std::path::PathBuf;

use win_layer1::ai::{
    load_sherpa_api, GazeCalibration, ImageFrame, OnnxRuntimeConfig, OnnxRuntimeHost,
    OpenSeeFaceConfig, OpenSeeFaceDetectionConfig, OpenSeeFaceDetector, OpenSeeFaceGaze,
    PixelFormat, SherpaAsrConfig, SherpaStreamingAsr,
};

fn usage() -> ! {
    eprintln!(
        "usage: ai_smoke --landmark-model <lm_model*_opt.onnx> --gaze-model <mnv3_gaze32_split_opt.onnx> --face-image <cropped-face.(png|jpg)> [--detection-model <mnv3_detection_opt.onnx>] [--onnxruntime <onnxruntime.dll>] [--device-id <n>] [--sherpa-library <sherpa-onnx-c-api.dll> --asr-encoder <encoder.onnx> --asr-decoder <decoder.onnx> --asr-joiner <joiner.onnx> --asr-tokens <tokens.txt> [--asr-provider <cpu|directml>]]"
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

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        usage();
    }

    let landmark_model = required_path(&args, "--landmark-model");
    let gaze_model = required_path(&args, "--gaze-model");
    let face_image = required_path(&args, "--face-image");
    let device_id = path_arg(&args, "--device-id")
        .and_then(|value| value.to_string_lossy().parse::<i32>().ok());

    let runtime = OnnxRuntimeHost::create(&OnnxRuntimeConfig {
        library_path: path_arg(&args, "--onnxruntime"),
        device_id,
    })?;
    println!("onnxruntime: loaded");

    let mut gaze = OpenSeeFaceGaze::create(
        &runtime,
        OpenSeeFaceConfig {
            landmark_model_path: landmark_model,
            gaze_model_path: gaze_model,
            ..OpenSeeFaceConfig::default()
        },
    )?;
    println!("openseeface: sessions created");

    if let Some(detection_model) = path_arg(&args, "--detection-model") {
        let mut detector = OpenSeeFaceDetector::create(
            &runtime,
            OpenSeeFaceDetectionConfig {
                model_path: detection_model,
                ..OpenSeeFaceDetectionConfig::default()
            },
        )?;
        let detection_image = image::open(&face_image)?.to_rgb8();
        let detection_frame = ImageFrame {
            width: detection_image.width(),
            height: detection_image.height(),
            format: PixelFormat::Rgb8,
            pixels: detection_image.as_raw(),
        };
        let detections = detector.detect(detection_frame, 4)?;
        println!("openseeface-detector: detections={detections:?}");
    }

    let image = image::open(&face_image)?.to_rgb8();
    let frame = ImageFrame {
        width: image.width(),
        height: image.height(),
        format: PixelFormat::Rgb8,
        pixels: image.as_raw(),
    };
    let face = gaze.infer_face(frame)?;
    let features = gaze.infer_eye_features(frame, &face.points)?;
    let sample = gaze.infer_gaze(frame, GazeCalibration::normalized_identity(), 0)?;
    println!(
        "openseeface: landmarks={} face_confidence={:.4} right_eye=({:.4},{:.4}) left_eye=({:.4},{:.4}) pupil_mean=({:.4},{:.4}) sample=({:.4},{:.4}) confidence={:.4}",
        face.points.len(),
        face.confidence,
        features.right_x_norm,
        features.right_y_norm,
        features.left_x_norm,
        features.left_y_norm,
        features.mean_xy().0,
        features.mean_xy().1,
        sample.x_norm,
        sample.y_norm,
        sample.confidence,
    );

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
            let silence = vec![0.0f32; 1600];
            let events = asr.push_audio(&silence)?;
            println!(
                "sherpa: recognizer created; silence push produced {} deictic events",
                events.len()
            );
        } else {
            println!("sherpa: ASR model arguments incomplete; skipped recognizer creation");
        }
    }

    println!("ai_smoke: ok");
    Ok(())
}
