(module
  (memory (export "memory") 1)
  (func (export "halve") (param $from i32) (param $width i32) (param $height i32) (param $to i32)
    (local $x i32) (local $y i32) (local $below i32) (local $out i32)
    (loop $rows
      (local.set $x (i32.const 0))
      (local.set $below (i32.add (local.get $from) (local.get $width)))
      (local.set $out (local.get $to))
      (loop $row
        (v128.store64_lane 0 (local.get $out)
          (i8x16.narrow_i16x8_u
            (i16x8.shr_u
              (i16x8.add
                (i16x8.add
                  (i16x8.extadd_pairwise_i8x16_u (v128.load (i32.add (local.get $from) (local.get $x))))
                  (i16x8.extadd_pairwise_i8x16_u (v128.load (i32.add (local.get $below) (local.get $x)))))
                (v128.const i16x8 2 2 2 2 2 2 2 2))
              (i32.const 2))
            (v128.const i64x2 0 0)))
        (local.set $out (i32.add (local.get $out) (i32.const 8)))
        (br_if $row (i32.lt_u (local.tee $x (i32.add (local.get $x) (i32.const 16))) (local.get $width))))
      (local.set $from (i32.add (local.get $below) (local.get $width)))
      (local.set $to (i32.add (local.get $to) (i32.shr_u (local.get $width) (i32.const 1))))
      (br_if $rows (i32.lt_u (local.tee $y (i32.add (local.get $y) (i32.const 2))) (local.get $height)))))
)
