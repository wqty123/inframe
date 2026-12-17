
#[cfg(test)]
mod tests {
    use crate::ai::*;

    #[test]
    fn sam_resize_preserves_aspect_ratio() {
        assert_eq!(sam_resized_dimensions(1920, 1080, 1024), (1024, 576));
        assert_eq!(sam_resized_dimensions(640, 1280, 1024), (512, 1024));
    }

    #[test]
    fn omniparser_stride_decoder_applies_sigmoid_ltrb_and_inverse_letterbox() {
        let transform = LetterboxTransform {
            scale: 0.5,
            pad_x: 0.0,
            pad_y: 8.0,
            input_width: 64,
            input_height: 64,
        };
        let cls_shape = [1, 1, 8, 8];
        let box_shape = [1, 4, 8, 8];
        let mut cls = vec![-20.0f32; 64];
        cls[2 * 8 + 3] = 20.0;
        let mut boxes = vec![0.0f32; 4 * 64];
        let cell = 2 * 8 + 3;
        boxes[cell] = 1.0;
        boxes[64 + cell] = 1.0;
        boxes[128 + cell] = 1.0;
        boxes[192 + cell] = 1.0;
        let detections =
            decode_omniparser_stride(&cls_shape, &cls, &box_shape, &boxes, 8.0, 0.5, transform);
        assert_eq!(detections.len(), 1);
        let detection = detections[0];
        assert!((detection.x1 - 40.0).abs() < 0.01);
        assert!((detection.y1 - 8.0).abs() < 0.01);
        assert!((detection.x2 - 72.0).abs() < 0.01);
        assert!((detection.y2 - 40.0).abs() < 0.01);
    }

    #[test]
    fn nms_keeps_highest_scoring_non_overlapping_box() {
        let a = RawDetection {
            score: 0.9,
            x1: 0.0,
            y1: 0.0,
            x2: 10.0,
            y2: 10.0,
        };
        let duplicate = RawDetection {
            score: 0.8,
            x1: 1.0,
            y1: 1.0,
            x2: 11.0,
            y2: 11.0,
        };
        let separate = RawDetection {
            score: 0.7,
            x1: 30.0,
            y1: 30.0,
            x2: 40.0,
            y2: 40.0,
        };
        let kept = nms_detections(vec![duplicate, separate, a], 0.1, 10);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0].score, 0.9);
    }

    #[test]
    fn rgb_preprocessing_uses_nchw_plane_order() {
        let frame = ImageFrame {
            width: 2,
            height: 1,
            format: PixelFormat::Rgb8,
            pixels: &[255, 0, 0, 0, 255, 0],
        };
        let data = preprocess_image_nchw(frame, 2, 1, ImageNormalization::zero_to_one()).unwrap();
        assert_eq!(data, vec![1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
    }

    #[test]
    fn bgra_preprocessing_drops_alpha_and_reorders_channels() {
        let frame = ImageFrame {
            width: 1,
            height: 1,
            format: PixelFormat::Bgra8,
            pixels: &[3, 2, 1, 255],
        };
        let data = preprocess_image_nchw(frame, 1, 1, ImageNormalization::zero_to_one()).unwrap();
        assert_eq!(data, vec![1.0 / 255.0, 2.0 / 255.0, 3.0 / 255.0]);
    }

    #[test]
    fn deictic_phrases_survive_bpe_and_cjk_tokenization() {
        let tokens = vec![
            "▁move".into(),
            "▁this".into(),
            "这".into(),
            "个".into(),
            "button".into(),
        ];
        let timestamps = vec![0.1, 0.2, 0.3, 0.36, 0.5];
        let events = extract_deictic_events(&tokens, &timestamps, true);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].text, "this");
        assert_eq!(events[1].text, "这个");
        assert_eq!(events[1].end_ms, 500);
        assert!(is_deictic_word("中间那个"));
        assert!(is_deictic_word("that one"));
    }

    #[test]
    fn mask_resize_preserves_nearest_values() {
        let resized = resize_mask_nearest(&[0.0, 1.0, 0.5, 0.25], 2, 2, 4, 4);
        assert_eq!(resized[0], 0.0);
        assert_eq!(resized[1], 0.0);
        assert_eq!(resized[2], 1.0);
        assert_eq!(resized[15], 0.25);
    }

    #[test]
    fn openseeface_landmark_decoder_untransposes_heatmap_coordinates() {
        let config = OpenSeeFaceConfig::default();
        let plane = config.heatmap_size * config.heatmap_size;
        let mut data = vec![0.0f32; config.landmark_count * 3 * plane];
        for landmark in 0..config.landmark_count {
            data[landmark * plane] = 0.1;
        }
        let landmark = 36;
        let row = 10usize;
        let column = 20usize;
        let index = row * config.heatmap_size + column;
        data[landmark * plane + index] = 0.95;
        data[(config.landmark_count + landmark) * plane + index] = 0.5;
        data[(config.landmark_count * 2 + landmark) * plane + index] = 0.5;

        let decoded = decode_openseeface_landmarks(&data, &config).unwrap();
        let point = decoded.points[landmark];
        let expected_x = 223.0 * column as f32 / 27.0 / 224.0;
        let expected_y = 223.0 * row as f32 / 27.0 / 224.0;
        assert!((point.x_norm - expected_x).abs() < 1e-5);
        assert!((point.y_norm - expected_y).abs() < 1e-5);
    }

    #[test]
    fn row_detection_parser_filters_scores() {
        let rows = vec![0.0, 0.0, 10.0, 20.0, 0.7, 3.0, 1.0, 1.0, 2.0, 2.0, 0.1, 4.0];
        let detections = parse_row_detections(&rows, 2.0, 2.0, 0.5).unwrap();
        assert_eq!(detections.len(), 1);
        assert_eq!(detections[0].label, "class_3");
        assert_eq!(detections[0].width, 20.0);
    }
}
