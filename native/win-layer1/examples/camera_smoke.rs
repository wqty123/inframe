#[cfg(windows)]
fn main() {
    use nokhwa::pixel_format::RgbFormat;
    use nokhwa::utils::{CameraIndex, RequestedFormat, RequestedFormatType};
    use nokhwa::{native_api_backend, Camera};

    let backend = native_api_backend();
    println!("backend: {backend:?}");
    match backend.map(nokhwa::query) {
        Some(Ok(cameras)) => {
            println!("cameras: {cameras:#?}");
        }
        Some(Err(err)) => {
            eprintln!("camera query failed: {err}");
            std::process::exit(1);
        }
        None => {
            eprintln!("no native camera backend");
            std::process::exit(1);
        }
    }

    let requested =
        RequestedFormat::new::<RgbFormat>(RequestedFormatType::AbsoluteHighestFrameRate);
    let mut camera = match Camera::new(CameraIndex::Index(0), requested) {
        Ok(camera) => camera,
        Err(err) => {
            eprintln!("camera open failed: {err}");
            std::process::exit(2);
        }
    };
    if let Err(err) = camera.open_stream() {
        eprintln!("camera stream failed: {err}");
        std::process::exit(3);
    }
    match camera.frame() {
        Ok(frame) => println!(
            "frame: {}x{} bytes={}",
            frame.resolution().width_x,
            frame.resolution().height_y,
            frame.buffer().len()
        ),
        Err(err) => {
            eprintln!("frame capture failed: {err}");
            std::process::exit(4);
        }
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("camera_smoke is only available on Windows");
    std::process::exit(1);
}
